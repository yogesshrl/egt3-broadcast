-- eGT3 Race Control, steward side. Loaded by EGT3-Broadcast.lua.
--
--   * watches every car for contacts, wall hits, spins, cars stopped on track, long off-tracks and lap cuts
--   * talks to the other stewards and to every driver's eGT3 script through the AC server (ac.OnlineEvent),
--     so several stewards in different places share one race control with nothing hosted by us
--   * jumps the replay to an incident and plays it (also for OBS clips), and returns to live
--   * steward hotkeys while AC has focus, admin chat commands
--
-- Wire format: must match driver/egt3-race-control.lua and server/racecontrol.js (server/racecontrol.test.js checks).

local RC = {}

local OP = { REPORT = 1, DECISION = 2, PENALTY = 3, PENALTY_UPDATE = 4, MESSAGE = 6, VOICE = 10 }
local KIND = { contact = 1, wall = 2, off = 3, spin = 4, stopped = 5, rejoin = 6, speeding = 7, yellow_pass = 8, manual = 9, cut = 10, pit_speeding = 11 }
local FLAG = { green = 0, fcy = 1, fcy_ending = 2, vsc = 3, vsc_ending = 4, sc = 5, sc_catch = 6, sc_passaround = 7, sc_ordering = 8, sc_in = 9, sc_pace = 10, ready_green = 11, red = 12 }
local PSTATUS = { to_serve = 0, served = 1, revoked = 2, converted = 3, applied = 4 }
local PENALTY = { warning = 1, time = 2, drive_through = 3, stop_go = 4, dsq = 5, positions = 6, black_white = 7 }

local VERSION = 1
local ROLE_DRIVER, ROLE_STEWARD = 1, 2

local KIND_NAME = {}
for k, v in pairs(KIND) do KIND_NAME[v] = k:gsub('_', '-') end

-- ---------------------------------------------------------------- state

local toHub = function() end        -- set by RC.init: sends a table to the eGT3 hub
local CAM = nil                     -- set by RC.init: cam.lua, so a replay gives the camera back afterwards
local stewardName = 'Steward'
local channels = nil                -- { rc, flag, hello } senders, created once online
local outq = {}                     -- messages waiting for the rate limit
local sendGap = 0
local netIn = {}                    -- received messages, handled on the next update
local sidToIndex, indexToSid = {}, {}
local mapAcc, idAcc = 99, 99
local helloSent = false

local det = {}                      -- per car detection state
local collQ = {}                    -- collisions reported by CSP this frame
local hitAt = {}                    -- car index -> session time of its last collision
local pendingWall = {}
local pairSeen = {}
local lapQ = {}

local samples = {}                  -- { clock, frame } pairs to find a replay frame from a session time
local sampleAcc = 0
local replay = nil                  -- current replay job
local hudHidden = false

local hotkeys = {}                  -- action -> { key, ctrl, shift }
local status = { net = 'offline', replay = 'live', lastNet = 0, received = 0, sent = 0, err = '' }

-- ---------------------------------------------------------------- helpers

local function now() return ac.getSim().currentSessionTime end

local function horizontal(v) return vec3(v.x, 0, v.z) end

local function refreshMap()
  local sim = ac.getSim()
  sidToIndex, indexToSid = {}, {}
  for i = 0, sim.carsCount - 1 do
    local c = ac.getCar(i)
    if c then
      sidToIndex[c.sessionID] = i
      indexToSid[i] = c.sessionID
    end
  end
end

local function sidOf(i) return indexToSid[i] or i end
local function indexOf(sid) if sid == nil or sid < 0 then return -1 end return sidToIndex[sid] or -1 end

local function report(kind, a, b, v1, v2, text)
  toHub({ type = 'incident', kind = KIND_NAME[kind], a = a, b = b or -1, v1 = v1 or 0, v2 = v2 or 0, t = math.floor(now()), text = text or '' })
end

-- ---------------------------------------------------------------- network (through the AC server)

local function copyRc(m)
  return { op = m.op, kind = m.kind, a = m.a, b = m.b, id = m.id, v1 = m.v1, v2 = m.v2, t = m.t, text = tostring(m.text or '') }
end

local function createChannels()
  if channels then return end
  local ok, err = pcall(function()
    channels = {}
    channels.rc = ac.OnlineEvent({
      ac.StructItem.key('egt3rc_v1'),
      op = ac.StructItem.uint8(),
      kind = ac.StructItem.uint8(),
      a = ac.StructItem.int16(),
      b = ac.StructItem.int16(),
      id = ac.StructItem.int32(),
      v1 = ac.StructItem.int32(),
      v2 = ac.StructItem.int32(),
      t = ac.StructItem.int32(),
      text = ac.StructItem.string(80),
    }, function(sender, m)
      local msg = copyRc(m)
      msg.channel = 'rc'
      msg.fromSid = sender and sender.sessionID or -1
      msg.self = sender ~= nil and sender.index == 0
      netIn[#netIn + 1] = msg
    end, ac.SharedNamespace.Shared)

    channels.flag = ac.OnlineEvent({
      ac.StructItem.key('egt3flag_v1'),
      state = ac.StructItem.uint8(),
      speed = ac.StructItem.int16(),
      id = ac.StructItem.int32(),
      text = ac.StructItem.string(60),
    }, function(sender, m)
      netIn[#netIn + 1] = { channel = 'flag', kind = m.state, v1 = m.speed, id = m.id, text = tostring(m.text or ''),
        fromSid = sender and sender.sessionID or -1, self = sender ~= nil and sender.index == 0 }
    end, ac.SharedNamespace.Shared)

    channels.hello = ac.OnlineEvent({
      ac.StructItem.key('egt3hello_v1'),
      role = ac.StructItem.uint8(),
      version = ac.StructItem.int16(),
      name = ac.StructItem.string(32),
    }, function(sender, m)
      if not sender then return end
      netIn[#netIn + 1] = { channel = 'hello', role = m.role, version = m.version, text = tostring(m.name or ''),
        fromSid = sender.sessionID, self = sender.index == 0 }
    end, ac.SharedNamespace.Shared)
  end)
  if not ok then
    channels = nil
    status.err = 'online events: ' .. tostring(err)
  end
end

local function enqueue(channel, data, repeatForNew)
  outq[#outq + 1] = { channel = channel, data = data, rep = repeatForNew }
  -- a flag change makes older queued flag changes pointless
  if channel == 'flag' then
    for k = #outq - 1, 1, -1 do if outq[k].channel == 'flag' then table.remove(outq, k) end end
  end
end

local function pumpOut(dt)
  sendGap = sendGap - dt
  if sendGap > 0 or #outq == 0 or not channels then return end
  local item = outq[1]
  local ok, sent = pcall(channels[item.channel], item.data, item.rep or nil)
  if ok and sent then
    table.remove(outq, 1)
    status.sent = status.sent + 1
  elseif not ok then
    table.remove(outq, 1)
    status.err = 'send: ' .. tostring(sent)
  end
  -- the original AC server carries these as chat messages: at most one every 200 ms
  sendGap = ac.getSim().directMessagingAvailable and 0.05 or 0.25
end

-- ---------------------------------------------------------------- detection (every car, from this PC)

local function carDet(i)
  local d = det[i]
  if not d then
    d = { hist = {}, vel = {}, pitLap = false, offSince = nil, offBack = 0, offReported = false, spinCd = 0, stopFor = 0, stopReported = false }
    det[i] = d
  end
  return d
end

local function carSize(c)
  local s = c.aabbSize
  if s and s.x > 1 and s.x < 4 and s.z > 2 and s.z < 10 then return s.x, s.z end
  return 2, 4.7
end

-- Do the two cars' outlines meet? Measured along both cars' own axes, with some room for online position lag.
local function carsTouch(c, o)
  local rel = o.position - c.position
  if math.abs(rel.y) > 2.5 or rel:length() > 8 then return false end
  local cw, cl = carSize(c)
  local ow, ol = carSize(o)
  for _, axis in ipairs({ c.side, c.look, o.side, o.look }) do
    local reach = (cw * math.abs(axis:dot(c.side)) + cl * math.abs(axis:dot(c.look))
      + ow * math.abs(axis:dot(o.side)) + ol * math.abs(axis:dot(o.look))) / 2
    if math.abs(axis:dot(rel)) > reach + 0.4 then return false end
  end
  return true
end

-- Which car was hit, or nil for a wall. CSP says "non-zero for cars" (read in the callback, it is cleared soon
-- after), but for remote cars that is often 0, so it also counts as contact when the outlines meet, or when a car
-- right next to this one reported a collision at the same moment.
local function resolveOther(car, with, t)
  if with and with ~= 0 then
    -- car number or car number + 1 isn't documented: take the one that is really there
    local near, nearD = nil, 12
    for _, cand in ipairs({ with - 1, with }) do
      local o = cand >= 0 and cand ~= car.index and ac.getCar(cand) or nil
      local dist = o and o.position:distance(car.position) or math.huge
      if dist < nearD then near, nearD = cand, dist end
    end
    if near then return near end
  end
  local best, bestD = nil, math.huge
  for k = 0, ac.getSim().carsCount - 1 do
    local o = k ~= car.index and ac.getCar(k) or nil
    if o and o.isConnected and not o.isInPitlane then
      local dist = o.position:distance(car.position)
      local both = hitAt[k] and math.abs(t - hitAt[k]) < 300 and dist < 7
      if dist < bestD and (both or carsTouch(car, o)) then best, bestD = k, dist end
    end
  end
  return best
end

-- Closing speed in km/h: the bigger of now and just before the hit, because the hit itself evens the speeds out.
local function closingSpeed(i, j)
  local a, b = ac.getCar(i), ac.getCar(j)
  local v = (a.velocity - b.velocity):length()
  local ha, hb = carDet(i).vel, carDet(j).vel
  for back = 0, 2 do
    local va, vb = ha[#ha - back], hb[#hb - back]
    if va and vb then v = math.max(v, (va - vb):length()) end
  end
  return v * 3.6
end

local function speedAgo(d, seconds)
  local h = d.hist
  local idx = #h - math.floor(seconds / 0.1)
  if idx < 1 then idx = 1 end
  return h[idx] or 0
end

local function detect(dt)
  local sim = ac.getSim()
  if sim.isReplayActive then collQ = {}; lapQ = {}; return end
  local racing = sim.isSessionStarted and not sim.isSessionFinished

  for i = 0, sim.carsCount - 1 do
    local c = ac.getCar(i)
    if c and c.isConnected then
      local d = carDet(i)
      d.acc = (d.acc or 0) + dt
      if d.acc >= 0.1 then
        d.acc = 0
        d.hist[#d.hist + 1] = c.speedKmh
        if #d.hist > 12 then table.remove(d.hist, 1) end
        d.vel[#d.vel + 1] = c.velocity:clone()
        if #d.vel > 4 then table.remove(d.vel, 1) end
      end

      if c.isInPitlane then d.pitLap = true end

      if not c.isInPitlane and racing then
        -- long off-track (lap cuts come separately, from the lap completed callback)
        if c.wheelsOutside >= 4 and c.speedKmh > 30 then
          d.offSince = d.offSince or now()
          d.offBack = 0
          if not d.offReported and now() - d.offSince > 1500 then
            d.offReported = true
            report(KIND.off, i, -1, c.speedKmh * 10, c.splinePosition * 10000)
          end
        elseif d.offSince then
          d.offBack = d.offBack + dt
          if d.offBack > 1 then d.offSince = nil; d.offReported = false end
        end

        -- spin: travelling sideways or backwards at speed
        d.spinCd = math.max(0, d.spinCd - dt)
        if c.speedKmh > 25 and d.spinCd == 0 then
          local vel = horizontal(c.velocity)
          local look = horizontal(c.look)
          if vel:length() > 0.1 and look:length() > 0.1 and vel:normalize():dot(look:normalize()) < -0.17 then
            d.spinCd = 8
            report(KIND.spin, i, -1, c.speedKmh * 10, c.splinePosition * 10000)
          end
        end

        -- stopped on track
        if c.speedKmh < 3 and not c.isRaceFinished then
          d.stopFor = d.stopFor + dt
          if d.stopFor > 4 and not d.stopReported then
            d.stopReported = true
            report(KIND.stopped, i, -1, 0, c.splinePosition * 10000)
          end
        elseif c.speedKmh > 30 then
          d.stopFor = 0
          d.stopReported = false
        end
      else
        d.stopFor = 0
      end
    end
  end

  -- collisions (CSP calls back once when a contact starts)
  local t = now()
  for _, hit in ipairs(collQ) do hitAt[hit.i] = hit.t end
  for _, hit in ipairs(collQ) do
    local i = hit.i
    local c = ac.getCar(i)
    if c and not c.isInPitlane then
      local other = resolveOther(c, hit.with, hit.t)
      if other then
        pendingWall[i], pendingWall[other] = nil, nil -- what looked like a wall was the other car
        local a, b = math.min(i, other), math.max(i, other)
        local key = a .. ':' .. b
        if not pairSeen[key] or math.abs(t - pairSeen[key]) > 2000 then -- abs: the clock restarts with each session
          pairSeen[key] = t
          report(KIND.contact, i, other, closingSpeed(i, other) * 10, c.splinePosition * 10000)
        end
      elseif c.speedKmh > 15 then
        local d = carDet(i)
        if not pendingWall[i] then pendingWall[i] = { at = t, pre = math.max(speedAgo(d, 0.3), c.speedKmh) } end
      end
    end
  end
  collQ = {}

  -- wall hits: judged by speed lost half a second later
  for i, w in pairs(pendingWall) do
    if math.abs(t - w.at) > 500 then
      local c = ac.getCar(i)
      if c then
        local lost = w.pre - c.speedKmh
        if lost > 10 then report(KIND.wall, i, -1, lost * 10, c.splinePosition * 10000) end
      end
      pendingWall[i] = nil
    end
  end

  -- Track limits: only laps AC itself marks invalid. (The callback's cut count is 1 for every lap, clean or not.)
  -- The lap's validity is read a moment later, once the car's state has caught up with the callback.
  for k = #lapQ, 1, -1 do
    local l = lapQ[k]
    l.wait = l.wait - dt
    if l.wait <= 0 then
      table.remove(lapQ, k)
      local c = ac.getCar(l.i)
      if c and c.isLastLapValid == false and not l.pitLap then
        report(KIND.cut, l.i, -1, 1, 0, 'Lap ' .. l.laps .. ' invalidated')
      end
    end
  end
end

-- ---------------------------------------------------------------- replay

local function frameAt(clock)
  local sim = ac.getSim()
  local best, bestD = nil, math.huge
  for k = #samples, 1, -1 do
    local s = samples[k]
    local dd = math.abs(s.clock - clock)
    if dd < bestD then best, bestD = s, dd end
    if s.clock < clock - 5000 then break end
  end
  local frameMs = sim.replayFrameMs > 0 and sim.replayFrameMs or 33
  if best then return math.max(0, math.floor(best.frame + (clock - best.clock) / frameMs)) end
  return math.max(0, math.floor(sim.replayFrames - 1 - (now() - clock) / frameMs))
end

local function setHidden(hidden)
  if hudHidden == hidden then return end
  hudHidden = hidden
  pcall(ac.setAppsHidden, hidden)
end

local function exitReplay()
  replay = nil
  setHidden(false)
  if ac.getSim().isReplayActive then ac.tryToToggleReplay(false) end
  if CAM then CAM.giveBack() end
  status.replay = 'live'
  toHub({ type = 'replay-status', status = 'live' })
end

local function startReplay(msg)
  local sim = ac.getSim()
  if sim.replayFrames <= 0 then
    toHub({ type = 'replay-status', status = 'unavailable', job = msg.job, error = 'AC is not recording a replay (enable replays in AC / Content Manager settings)' })
    return
  end
  replay = {
    job = msg.job,
    frame = frameAt((msg.t or now()) - (msg.preroll or 5) * 1000),
    car = msg.car,
    cam = msg.cam or 'chase',
    duration = msg.duration,     -- seconds to play, nil = play until told otherwise
    clean = msg.clean,
    exitAfter = msg.exitAfter,
    waitGo = msg.waitGo,          -- hold on the first frame until the hub says OBS is recording
    phase = 'enter',
    waited = 0,
  }
end

local CAMS = { cockpit = 0, car = 1, chase = 2, tv = 3, heli = 4 }

local function updateReplay(dt)
  local sim = ac.getSim()
  if not sim.isReplayActive then
    for k = #samples, 1, -1 do if samples[k].frame >= sim.replayFrames then table.remove(samples, k) end end
    sampleAcc = sampleAcc + dt
    if sampleAcc >= 0.5 and sim.replayFrames > 0 then
      sampleAcc = 0
      samples[#samples + 1] = { clock = now(), frame = sim.replayFrames - 1 }
      if #samples > 14400 then table.remove(samples, 1) end -- two hours
    end
  end
  if not replay then return end
  if replay.phase ~= 'enter' and not sim.isReplayActive then exitReplay(); return end -- closed from AC's own menu

  if replay.phase == 'enter' then
    if not sim.isReplayActive then
      if replay.waited == 0 and not ac.tryToToggleReplay(true, 0) then
        toHub({ type = 'replay-status', status = 'unavailable', job = replay.job, error = 'replay not available right now' })
        replay = nil
        return
      end
      replay.waited = replay.waited + dt
      if replay.waited > 3 then
        toHub({ type = 'replay-status', status = 'unavailable', job = replay.job, error = 'replay did not start' })
        replay = nil
      end
      return
    end
    replay.phase = replay.waitGo and 'ready' or 'play'
    if CAM then CAM.lend() end
    replay.elapsed = 0
    replay.readyFor = 0
    if replay.clean then setHidden(true) end
    if replay.car and replay.car >= 0 then ac.focusCar(replay.car) end
    local cam = CAMS[replay.cam] or 2
    ac.setCurrentCamera(cam)
    if cam == 2 then pcall(ac.setCurrentDrivableCamera, ac.DrivableCamera.Chase) end
    status.replay = 'replay'
    toHub({ type = 'replay-status', status = replay.waitGo and 'ready' or 'playing', job = replay.job, frame = replay.frame })
  end

  if replay.phase == 'ready' then
    ac.setReplayPosition(replay.frame, 0)
    replay.readyFor = replay.readyFor + dt
    if replay.readyFor > 15 then
      toHub({ type = 'replay-status', status = 'unavailable', job = replay.job, error = 'clip was not started' })
      exitReplay()
    end
    return
  end

  if replay.phase == 'play' then
    -- drive the playback ourselves at real speed, so a clip is always the same length
    replay.elapsed = replay.elapsed + dt
    local frameMs = sim.replayFrameMs > 0 and sim.replayFrameMs or 33
    local pos = replay.frame + replay.elapsed * 1000 / frameMs
    local last = sim.replayFrames - 1
    if pos >= last then pos = last end
    ac.setReplayPosition(math.floor(pos), pos - math.floor(pos))
    if replay.car and replay.car >= 0 and sim.focusedCar ~= replay.car then ac.focusCar(replay.car) end
    if (replay.duration and replay.elapsed >= replay.duration) or pos >= last then
      local job = replay.job
      if replay.exitAfter then exitReplay() else replay.phase = 'hold'; setHidden(false) end
      toHub({ type = 'replay-status', status = 'done', job = job })
    end
  end
end

-- ---------------------------------------------------------------- hotkeys

local function updateHotkeys()
  if ac.getUI().wantCaptureKeyboard then return end
  local ctrl = ac.isKeyDown(ui.KeyIndex.Control)
  local shift = ac.isKeyDown(ui.KeyIndex.Shift)
  for action, hk in pairs(hotkeys) do
    if hk.key and ac.isKeyPressed(hk.key) and (hk.ctrl or false) == ctrl and (hk.shift or false) == shift then
      toHub({ type = 'hotkey', action = action, focus = ac.getSim().focusedCar })
    end
  end
end

-- ---------------------------------------------------------------- public

function RC.init(sendToHub, cameras)
  toHub = sendToHub
  CAM = cameras
  ac.onCarCollision(-1, function(i)
    local c = ac.getCar(i)
    collQ[#collQ + 1] = { i = i, with = c and c.collidedWith or 0, t = now() }
  end)
  -- in and out laps don't count as track limits: AC may mark them invalid for the pit lane alone
  ac.onLapCompleted(-1, function(i, _, _, _, laps)
    local d = carDet(i)
    lapQ[#lapQ + 1] = { i = i, laps = laps or 0, pitLap = d.pitLap, wait = 0.5 }
    d.pitLap = false
  end)
end

-- Commands from the hub (already parsed JSON). Returns true if handled.
function RC.handle(msg)
  local t = msg.type
  if t == 'net-send' then
    createChannels()
    enqueue('rc', { op = msg.op, kind = msg.kind or 0, a = msg.aSid or -1, b = msg.bSid or -1, id = msg.id or 0,
      v1 = msg.v1 or 0, v2 = msg.v2 or 0, t = msg.t or 0, text = msg.text or '' })
  elseif t == 'flag-send' then
    createChannels()
    enqueue('flag', { state = msg.state, speed = msg.speed or 0, id = msg.id or 0, text = msg.text or '' }, true)
  elseif t == 'rc-config' then
    stewardName = tostring(msg.name or stewardName)
    hotkeys = type(msg.hotkeys) == 'table' and msg.hotkeys or {}
    helloSent = false
  elseif t == 'replay' then
    startReplay(msg)
  elseif t == 'replay-go' then
    if replay and replay.phase == 'ready' and replay.job == msg.job then replay.phase = 'play' end
  elseif t == 'live' then
    exitReplay()
  elseif t == 'chat' and type(msg.text) == 'string' and msg.text ~= '' then
    if not ac.sendChatMessage(msg.text) then toHub({ type = 'chat-status', ok = false, text = msg.text }) end
  else
    return false
  end
  return true
end

function RC.update(dt)
  local sim = ac.getSim()

  mapAcc = mapAcc + dt
  if mapAcc > 1 then mapAcc = 0; refreshMap() end

  if sim.isOnlineRace then
    createChannels()
    if channels and not helloSent then
      helloSent = true
      enqueue('hello', { role = ROLE_STEWARD, version = VERSION, name = stewardName }, true)
    end
  end

  -- incoming network messages -> hub, with session IDs turned into this PC's car indexes
  if #netIn > 0 then
    local pending = netIn
    netIn = {}
    for _, m in ipairs(pending) do
      m.type = 'net'
      if m.channel == 'rc' then
        m.aSid, m.bSid = m.a, m.b
        m.a, m.b = indexOf(m.a), indexOf(m.b)
      end
      status.received = status.received + 1
      status.lastNet = os.clock()
      toHub(m)
    end
  end

  pumpOut(dt)
  detect(dt)
  updateReplay(dt)
  updateHotkeys()

  idAcc = idAcc + dt
  if idAcc > 2 then
    idAcc = 0
    local me = ac.getCar(0)
    status.net = sim.isOnlineRace and (channels and 'online' or 'starting') or 'offline'
    toHub({
      type = 'rc-id',
      mySid = me and me.sessionID or 0,
      myIndex = 0,
      online = sim.isOnlineRace,
      direct = sim.directMessagingAvailable,
      replayFrames = sim.replayFrames,
      replayActive = sim.isReplayActive,
      queue = #outq,
      err = status.err ~= '' and status.err or nil,
    })
  end
end

function RC.hudHidden() return hudHidden end
function RC.status() return status, #outq end

return RC
