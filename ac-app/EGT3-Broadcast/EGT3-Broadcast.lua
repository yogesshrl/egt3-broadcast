-- eGT3 Broadcast + Race Control
-- One app, installed by dragging the zip into Content Manager:
--   1. starts the bundled eGT3 server (server/egt3-server.exe) with AC, unless one is already running
--   2. streams live race state to it over a WebSocket
--   3. applies director commands (focus car, camera) sent back from the director panel
--   4. shows the broadcast HUD in game (CSP's Chromium draws the same page OBS uses)
--   5. cameras (cam.lua): every AC camera plus eGT3's own, switched by hand or by the automatic director
--   6. race control for stewards (rc.lua): incident detection, replays, messages to drivers and other stewards
--   7. telemetry of every car (tel.lua), recorded by the hub while switched on
--
-- Design rules, learned from CMRT:
--   * Graphics are a web page rendered out of process, so a bad frame there can't stall AC.
--   * Never guess session changes: send the session index + type + clock and let the server decide.
--   * Never swallow errors silently: the last error is shown in the app window and sent to the server.

local RC = require('rc')
local CAM = require('cam')
local TEL = require('tel')

local cfg = ac.storage({ host = '127.0.0.1', port = 9750, rateHz = 10, autoStart = true, lan = false, inGame = true, hudFps = 30 })

local SPEC = 1            -- protocol version, bump when message shapes change
local TRACK_POINTS = 400  -- samples of the AI spline sent once per connection for the track map

local APP_DIR = ac.getFolder(ac.FolderID.ScriptOrigin)
local DATA_DIR = ac.getFolder(ac.FolderID.ACDocuments) .. '/egt3-broadcast'
local SERVER_EXE = APP_DIR .. '/server/egt3-server.exe'

local ws = nil
local linked = false      -- true after the server said hello on this connection
local lastError = ''
local framesSent = 0
local liveAcc, metaAcc = 0, 99
local trackSent = false
local inbox = {}

-- server process state: 'checking' | 'starting' | 'running' | 'external' | 'remote' | 'off' | 'stopped' | 'failed'
local server = { state = 'checking', log = {}, exitCode = nil }

local function baseUrl() return string.format('http://127.0.0.1:%d', cfg.port) end
local function isLocalHost() return cfg.host == '127.0.0.1' or cfg.host == 'localhost' end

-- ---------------------------------------------------------------- helpers

-- CSP arrays are 0-based; turn them into plain Lua lists so JSON gets real arrays.
local function list(arr)
  local out = {}
  if arr == nil then return out end
  local n = #arr
  for k = 0, n - 1 do out[k + 1] = arr[k] end
  return out
end

local function round(v, d)
  local m = 10 ^ (d or 0)
  return math.floor(v * m + 0.5) / m
end

local function send(tbl)
  if not ws or not linked then return end
  local ok, err = pcall(function() ws(JSON.stringify(tbl)) end)
  if ok then framesSent = framesSent + 1 else lastError = 'send: ' .. tostring(err) end
end

local function serverLog(line)
  for l in tostring(line):gmatch('[^\r\n]+') do
    server.log[#server.log + 1] = l
    if #server.log > 6 then table.remove(server.log, 1) end
  end
end

-- ---------------------------------------------------------------- bundled server

local function launchServer()
  if not io.fileExists(SERVER_EXE) then
    server.state = 'failed'
    lastError = 'server missing: ' .. SERVER_EXE
    return
  end
  server.state = 'starting'
  io.createDir(DATA_DIR)
  local ok, err = pcall(os.runConsoleProcess, {
    filename = SERVER_EXE,
    arguments = {
      '--port', tostring(cfg.port),
      '--host', cfg.lan and '0.0.0.0' or '127.0.0.1',
      '--data', DATA_DIR,
      '--overlay', APP_DIR .. '/overlay',
    },
    workingDirectory = APP_DIR .. '/server',
    terminateWithScript = false, -- survive app reloads; CSP still ties the process to AC, so it closes with AC
    dataCallback = function(isErr, data)
      serverLog(data)
      if not isErr and tostring(data):find('eGT3 broadcast server on') then server.state = 'running' end
    end,
  }, function(e, result)
    server.exitCode = result and result.exitCode or -1
    if server.exitCode == 2 then
      server.state = 'external' -- port already taken by another eGT3 server: we just use that one
    else
      server.state = 'stopped'
      if e then lastError = 'server: ' .. tostring(e) end
    end
  end)
  if not ok then
    server.state = 'failed'
    lastError = 'could not start server: ' .. tostring(err)
  end
end

-- Reuse a server that's already running (another AC session, or one started by hand); otherwise start ours.
local function ensureServer()
  if not isLocalHost() then server.state = 'remote'; return end
  if not cfg.autoStart then server.state = 'off'; return end
  server.state = 'checking'
  web.get(baseUrl() .. '/health', function(err, response)
    if not err and response and response.status == 200 and tostring(response.body):find('egt3%-broadcast') then
      server.state = 'external'
    else
      launchServer()
    end
  end)
end

-- ---------------------------------------------------------------- messages

local function buildTrack()
  local sim = ac.getSim()
  local pts = {}
  for i = 0, TRACK_POINTS - 1 do
    local p = ac.trackProgressToWorldCoordinate(i / TRACK_POINTS)
    pts[#pts + 1] = { round(p.x, 1), round(p.z, 1) }
  end
  return {
    type = 'track',
    id = ac.getTrackID(),
    layout = ac.getTrackLayout(),
    name = ac.getTrackName(),
    lengthM = round(sim.trackLengthM, 0),
    splits = list(sim.lapSplits),
    points = pts,
  }
end

local function buildMeta()
  local sim = ac.getSim()
  local cars = {}
  for i = 0, sim.carsCount - 1 do
    local c = ac.getCar(i)
    if c then
      cars[#cars + 1] = {
        i = i,
        sid = c.sessionID,
        name = ac.getDriverName(i) or '',
        nation = ac.getDriverNationCode(i) or '',
        number = ac.getDriverNumber(i) or '',
        team = ac.getDriverTeam(i) or '',
        carId = ac.getCarID(i) or '',
        car = ac.getCarName(i) or '',
        brand = ac.getCarBrand(i) or '',
        tyre = ac.getTyresName(i, c.compoundIndex) or '',
        remote = c.isRemote,
        ai = c.isAIControlled,
        bestSplits = list(c.bestSplits),
        bestLapSplits = list(c.bestLapSplits),
      }
    end
  end
  return { type = 'meta', server = sim.isOnlineRace and (ac.getServerName() or '') or 'Offline', cars = cars }
end

local function buildLive()
  local sim = ac.getSim()
  local session = ac.getSession(sim.currentSessionIndex)
  local cars = {}
  for i = 0, sim.carsCount - 1 do
    local c = ac.getCar(i)
    if c then
      cars[#cars + 1] = {
        i = i,
        sid = c.sessionID,
        pos = c.racePosition,
        spl = round(c.splinePosition, 5),
        lap = c.lapCount,
        lt = c.lapTimeMs,
        best = c.bestLapTimeMs,
        last = c.previousLapTimeMs,
        lastOk = c.isLastLapValid,
        sec = c.currentSector,
        splits = list(c.currentSplits),
        lastSplits = list(c.lastSplits),
        pit = c.isInPitlane,
        box = c.isInPit,
        con = c.isConnected,
        hide = c.isHidingLabels,
        ret = c.isRetired,
        fin = c.isRaceFinished,
        spd = round(c.speedKmh, 0),
        comp = c.compoundIndex,
        x = round(c.position.x, 1),
        z = round(c.position.z, 1),
        dist = round(c.drivenInRace, 1),
      }
    end
  end
  return {
    type = 'live',
    spec = SPEC,
    t = sim.time,                       -- AC clock in ms, monotonic: the server times gaps with this
    session = {
      index = sim.currentSessionIndex,
      kind = sim.raceSessionType,       -- ac.SessionType: 1 P, 2 Q, 3 R
      timed = sim.isTimedRace,
      laps = session and session.laps or 0,
      extra = session and session.hasAdditionalLap or false,
      timeLeft = round(sim.sessionTimeLeft, 0),
      clock = round(sim.currentSessionTime, 0),
      toStart = round(sim.timeToSessionStart, 0),
      started = sim.isSessionStarted,
      finished = sim.isSessionFinished,
      leaderLaps = sim.leaderLapCount,
      flag = sim.raceFlagType,
      flagCar = sim.raceFlagCause,
      online = sim.isOnlineRace,
      replay = sim.isReplayActive,
    },
    focus = CAM.focus(),
    cam = CAM.state(),
    weather = {
      air = round(sim.ambientTemperature, 1),
      road = round(sim.roadTemperature, 1),
      rain = round(sim.rainIntensity, 2),
      grip = round(sim.roadGrip, 3),
    },
    err = lastError ~= '' and lastError or nil,
    cars = cars,
  }
end

-- ---------------------------------------------------------------- commands from the director

local function handle(raw)
  local msg = JSON.parse(raw)
  if type(msg) ~= 'table' then return end
  if RC.handle(msg) or CAM.handle(msg) or TEL.handle(msg) then return end
  if msg.type == 'hello' then
    linked = true
    trackSent = false
    metaAcc = 99
  elseif msg.type == 'resync' then
    trackSent = false
    metaAcc = 99
  end
end

-- ---------------------------------------------------------------- connection

local function connect()
  if ws then return end
  local url = string.format('ws://%s:%d/bridge', cfg.host, cfg.port)
  ws = web.socket(url, nil, function(data) inbox[#inbox + 1] = data end, {
    encoding = 'utf8',
    reconnect = true,
    onError = function(err)
      linked = false
      -- refusals while our own server is still booting are expected; don't flag them as errors
      if server.state ~= 'starting' and server.state ~= 'checking' then lastError = 'socket: ' .. tostring(err) end
    end,
    onClose = function()
      linked = false
      ws = nil
    end,
  })
end

-- ---------------------------------------------------------------- in-game HUD
-- The same overlay page OBS shows, rendered by CSP's built-in Chromium (CEF). CEF runs in its own process and
-- hands frames over as a shared GPU texture, so a heavy page can't stall the sim; we only draw one image.

local WebBrowser = nil
local hud = { browser = nil, status = 'off', url = nil }

local function hudUrl() return baseUrl() .. '/?ingame=1' end

local function disposeHud()
  if hud.browser then
    pcall(function() hud.browser:dispose() end)
    hud.browser = nil
  end
end

local function ensureHud()
  if hud.browser then return hud.browser end
  if not WebBrowser then
    local ok, lib = pcall(require, 'shared/web/browser')
    if not ok then
      hud.status = 'unavailable'
      lastError = 'in-game HUD needs CSP 0.2.x+ web browser: ' .. tostring(lib)
      cfg.inGame = false
      return nil
    end
    WebBrowser = lib
  end
  local px = ac.getSim().windowSize
  hud.browser = WebBrowser({
    size = vec2(px.x, px.y),
    backgroundColor = rgbm(0, 0, 0, 0),   -- transparent page background
    targetFPS = cfg.hudFps,
    dataKey = 'egt3-hud',
    features = { remoteFonts = true, javascript = true, imageLoading = true, localStorage = false, databases = false, webGL = false },
  })
  hud.browser:onDrawEmpty('skip')         -- while loading or on errors, draw nothing over the race
  hud.browser:navigate(hudUrl())
  hud.url = hudUrl()
  return hud.browser
end

function drawHud(dt)
  if not cfg.inGame or not linked or RC.hudHidden() then return end
  local ok, err = pcall(function()
    local b = ensureHud()
    if not b then return end
    b:resize(ac.getSim().windowSize) -- no-op unless the AC window size changed
    ui.beginPremultipliedAlphaTexture()
    local state = b:draw(vec2(0, 0), ac.getUI().windowSize, false)
    ui.endPremultipliedAlphaTexture()
    if b:installing() then hud.status = 'installing'
    elseif state == 'loadError' then hud.status = 'loadError'
    elseif state == 'crash' then hud.status = 'crash'
    elseif state == 'loading' then hud.status = 'loading'
    else hud.status = 'showing' end
  end)
  if not ok then lastError = 'in-game HUD: ' .. tostring(err) end
end

-- ---------------------------------------------------------------- main loop

local started = false

function script.update(dt)
  local ok, err = pcall(function()
    if not started then
      started = true
      web.timeouts(1000, 1000, 2000, 2000)
      ensureServer()
      RC.init(send, CAM)
      CAM.init(send)
      TEL.init(send)
    end

    connect()

    -- free Chromium's memory when the in-game HUD is switched off
    if not cfg.inGame and hud.browser then
      disposeHud()
      hud.status = 'off'
    end

    -- commands are applied here, on the sim update, never inside the socket callback
    if #inbox > 0 then
      local pending = inbox
      inbox = {}
      for _, raw in ipairs(pending) do handle(raw) end
    end

    RC.update(dt)
    CAM.update(dt)
    TEL.update(dt, linked)

    if not linked then return end
    if server.state == 'starting' or server.state == 'checking' then server.state = 'running' end

    if not trackSent then
      send(buildTrack())
      trackSent = true
    end

    metaAcc = metaAcc + dt
    if metaAcc >= 2 then
      metaAcc = 0
      send(buildMeta())
    end

    liveAcc = liveAcc + dt
    if liveAcc >= 1 / cfg.rateHz then
      liveAcc = 0
      send(buildLive())
    end
  end)
  if not ok then lastError = 'update: ' .. tostring(err) end
end

-- ---------------------------------------------------------------- app window

function windowCameras() CAM.window(linked) end

local STATE_TEXT = {
  checking = 'Looking for the overlay server...',
  starting = 'Starting the overlay server...',
  running = 'Overlay server running',
  external = 'Using an overlay server that was already running',
  remote = 'Sending to a server on another PC',
  off = 'Auto-start is off: start the server yourself',
  stopped = 'Overlay server stopped',
  failed = 'Overlay server could not start',
}

function windowMain(dt)
  local green, amber, red = rgbm(0.35, 0.85, 0.45, 1), rgbm(1, 0.7, 0.25, 1), rgbm(1, 0.45, 0.35, 1)

  ui.textColored(linked and 'LIVE: overlay is receiving data' or 'Not connected yet', linked and green or amber)
  local st = server.state
  ui.textColored(STATE_TEXT[st] or st, (st == 'running' or st == 'external' or st == 'remote') and green or (st == 'failed' or st == 'stopped') and red or amber)
  ui.text('Frames sent: ' .. framesSent)

  ui.separator()
  if ui.checkbox('Show the HUD in game', cfg.inGame) then cfg.inGame = not cfg.inGame end
  if cfg.inGame then
    local HUD_TEXT = {
      off = 'In-game HUD: waiting for data',
      loading = 'In-game HUD: loading...',
      installing = 'In-game HUD: CSP is installing its Chromium (first time only)...',
      showing = 'In-game HUD: showing',
      loadError = 'In-game HUD: page failed to load (try Reload)',
      crash = 'In-game HUD: Chromium crashed (try Reload)',
      unavailable = 'In-game HUD: not available in this CSP version',
    }
    ui.textColored(HUD_TEXT[hud.status] or hud.status, hud.status == 'showing' and green or (hud.status == 'loadError' or hud.status == 'crash') and red or amber)
    if hud.browser and ui.button('Reload in-game HUD') then hud.browser:navigate(hudUrl()) end
  end

  ui.separator()
  ui.text('OBS Browser source (1920 x 1080):')
  ui.text(baseUrl() .. '/')
  if ui.button('Copy OBS URL') then ac.setClipboardText(baseUrl() .. '/') end
  ui.sameLine()
  if ui.button('Open overlay') then os.openURL(baseUrl() .. '/?bg=1') end
  ui.sameLine()
  if ui.button('Open director (cameras)') then os.openURL(baseUrl() .. '/director') end
  if ui.button('Sponsors & settings') then os.openURL(baseUrl() .. '/settings') end

  ui.separator()
  local rs, queued = RC.status()
  local sim = ac.getSim()
  ui.text('Race control')
  ui.textColored(sim.isOnlineRace and ('Online: ' .. rs.received .. ' received, ' .. rs.sent .. ' sent' .. (queued > 0 and (', ' .. queued .. ' waiting') or ''))
    or 'Offline: incidents are detected, nothing is sent to drivers', sim.isOnlineRace and green or amber)
  ui.textColored(sim.replayFrames > 0 and 'Replay is recording: incidents can be replayed' or 'Replay is not recording: turn on replays in AC settings',
    sim.replayFrames > 0 and green or amber)
  if ui.button('Open race control') then os.openURL(baseUrl() .. '/steward') end
  if rs.replay == 'replay' then
    ui.sameLine()
    if ui.button('Back to live') then RC.handle({ type = 'live' }) end
  end

  ui.separator()
  TEL.window(linked)
  if ui.button('Open telemetry') then os.openURL(baseUrl() .. '/telemetry') end

  ui.separator()
  if ui.checkbox('Start the overlay server with AC', cfg.autoStart) then cfg.autoStart = not cfg.autoStart end
  if ui.checkbox('Allow director from phones / other PCs (LAN)', cfg.lan) then cfg.lan = not cfg.lan end
  if st == 'stopped' or st == 'failed' or st == 'off' then
    if ui.button('Start server now') then launchServer() end
    ui.sameLine()
  end
  if ui.button('Resend track + entry list') then
    trackSent = false
    metaAcc = 99
  end

  if lastError ~= '' then
    ui.separator()
    ui.textWrapped('Last error: ' .. lastError)
    if ui.button('Clear error') then lastError = '' end
  end
  if #server.log > 0 and (st == 'stopped' or st == 'failed') then
    ui.separator()
    ui.textWrapped(table.concat(server.log, '\n'))
  end
end
