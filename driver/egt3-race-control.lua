-- eGT3 Race Control: driver script.
--
-- This is a CSP online script. The server loads it for every driver, so drivers install nothing.
-- In the server's CSP extra options (Assetto Hosting panel: CSP Options > CSP Extra Options):
--
--   [SCRIPT_...]
--   SCRIPT = 'https://<where this file is hosted>/egt3-race-control.lua'
--
--   [EGT3_RACE_CONTROL]
--   SOUNDS = 'https://<where the sounds are hosted>'   ; optional: fcy.mp3, sc.mp3, green.mp3, penalty.mp3, message.mp3
--   RELAY = 'https://<eGT3 relay>'                     ; optional: voice messages from stewards
--
-- What it does on each driver's PC:
--   * shows race control on screen: FCY / VSC / safety car with the speed limit, green flag, penalties for
--     this driver (and whether they're served), steward messages, investigation notices
--   * reports this driver's own contacts, wall hits, spins, stops and lap cuts to the stewards. The driver's
--     PC runs full physics for its own car, so these are more accurate than anything a steward's PC can see
--   * reports speeding under FCY / VSC / safety car, and penalties served in the pit lane
--
-- Wire format: must match ac-app/EGT3-Broadcast/rc.lua and server/racecontrol.js (server/racecontrol.test.js checks).

local OP = { REPORT = 1, DECISION = 2, PENALTY = 3, PENALTY_UPDATE = 4, MESSAGE = 6, VOICE = 10 }
local KIND = { contact = 1, wall = 2, off = 3, spin = 4, stopped = 5, rejoin = 6, speeding = 7, yellow_pass = 8, manual = 9, cut = 10, pit_speeding = 11 }
local FLAG = { green = 0, fcy = 1, fcy_ending = 2, vsc = 3, vsc_ending = 4, sc = 5, sc_catch = 6, sc_passaround = 7, sc_ordering = 8, sc_in = 9, sc_pace = 10, ready_green = 11, red = 12 }
local PSTATUS = { to_serve = 0, served = 1, revoked = 2, converted = 3, applied = 4 }
local PENALTY = { warning = 1, time = 2, drive_through = 3, stop_go = 4, dsq = 5, positions = 6, black_white = 7 }

local VERSION = 1
local ROLE_DRIVER = 1

local FLAG_TEXT = {
  [FLAG.green] = 'GREEN FLAG', [FLAG.fcy] = 'FULL COURSE YELLOW', [FLAG.fcy_ending] = 'FCY ENDING',
  [FLAG.vsc] = 'VIRTUAL SAFETY CAR', [FLAG.vsc_ending] = 'VSC ENDING', [FLAG.sc] = 'SAFETY CAR',
  [FLAG.sc_catch] = 'CATCH THE SAFETY CAR', [FLAG.sc_passaround] = 'LAPPED CARS MAY OVERTAKE',
  [FLAG.sc_ordering] = 'CLASS ORDERING', [FLAG.sc_in] = 'SAFETY CAR IN THIS LAP', [FLAG.sc_pace] = 'LEADER SETS THE PACE',
  [FLAG.ready_green] = 'READY FOR GREEN', [FLAG.red] = 'RED FLAG',
}
local FLAG_HINT = {
  [FLAG.fcy] = 'Slow down to the limit. No overtaking.',
  [FLAG.fcy_ending] = 'Green soon. Stay at the limit, no overtaking.',
  [FLAG.vsc] = 'Keep to the limit. No overtaking.',
  [FLAG.vsc_ending] = 'Green soon. Keep to the limit.',
  [FLAG.sc] = 'Close up behind the leader. No overtaking.',
  [FLAG.sc_catch] = 'Catch the queue. No overtaking.',
  [FLAG.sc_passaround] = 'Lapped cars: overtake and rejoin the back of the queue.',
  [FLAG.sc_ordering] = 'Classes: let the faster class through as instructed.',
  [FLAG.sc_in] = 'Restart at the end of this lap. No overtaking before the line.',
  [FLAG.sc_pace] = 'The leader controls the pace. Hold position.',
  [FLAG.ready_green] = 'Be ready. Race resumes at the line.',
  [FLAG.red] = 'Session stopped. Slow down and return to the pit lane.',
  [FLAG.green] = 'Racing resumes.',
}
local PENALTY_TEXT = {
  [PENALTY.warning] = 'WARNING', [PENALTY.time] = 'TIME PENALTY', [PENALTY.drive_through] = 'DRIVE-THROUGH PENALTY',
  [PENALTY.stop_go] = 'STOP-GO PENALTY', [PENALTY.dsq] = 'DISQUALIFIED', [PENALTY.positions] = 'POSITION PENALTY',
  [PENALTY.black_white] = 'BLACK AND WHITE FLAG',
}

local C = {
  panel = rgbm(0.06, 0.07, 0.09, 0.92), text = rgbm(0.95, 0.96, 0.98, 1), muted = rgbm(0.62, 0.66, 0.72, 1),
  accent = rgbm(1, 0.416, 0.075, 1), yellow = rgbm(1, 0.82, 0.1, 1), green = rgbm(0.13, 0.83, 0.42, 1),
  red = rgbm(0.95, 0.2, 0.2, 1), white = rgbm(1, 1, 1, 1),
}

-- ---------------------------------------------------------------- config from the server

local soundsBase, relayBase = '', ''
ac.onOnlineWelcome(function(_, config)
  if not config then return end
  soundsBase = tostring(config:get('EGT3_RACE_CONTROL', 'SOUNDS', '') or ''):gsub('/+$', '')
  relayBase = tostring(config:get('EGT3_RACE_CONTROL', 'RELAY', '') or ''):gsub('/+$', '')
end)

local player = nil
local function play(urlOrName)
  local url = urlOrName
  if not url:find('^https?://') then
    if soundsBase == '' then return end
    url = soundsBase .. '/' .. urlOrName
  end
  pcall(function()
    player = player or ui.MediaPlayer()
    player:setSource(url):setVolume(0.9):setAutoPlay(true)
  end)
end

-- ---------------------------------------------------------------- state

local me = ac.getCar(0)
local mySid = me and me.sessionID or 0
local seq = 1
local myReports = {}           -- report ids I sent, to show investigation notices
local flag = { state = FLAG.green, speed = 0, since = -1e9, text = '' }
local penalties = {}           -- id -> { type, seconds, reason, status, deadlineLaps, issuedLap }
local notices = {}             -- small lines under the main banner
local clock = 0

local function nextId()
  local id = (mySid % 32768) * 65536 + (seq % 65536)
  seq = seq + 1
  return id
end

local function notice(title, text, color, seconds, sound)
  notices[#notices + 1] = { title = title, text = text or '', color = color or C.accent, untilT = clock + (seconds or 10) }
  if #notices > 3 then table.remove(notices, 1) end
  if sound then play(sound) end
end

-- ---------------------------------------------------------------- network

local outq = {}
local gap = 0
local rc, flagCh, hello

local function forMe(sid) return sid == -1 or sid == mySid end

local function onRc(sender, m)
  local op, a = m.op, m.a
  if op == OP.MESSAGE and forMe(a) then
    local text = tostring(m.text or '')
    if m.kind == 1 then
      notice('BLUE FLAG', text, rgbm(0.2, 0.5, 1, 1), 8, 'message.mp3')
    else
      notice(a == mySid and 'RACE CONTROL TO YOU' or 'RACE CONTROL', text, C.accent, 12, 'message.mp3')
    end
  elseif op == OP.VOICE and forMe(a) and relayBase ~= '' then
    local id = tostring(m.text or ''):gsub('[^%w%-_]', '')
    if id ~= '' then
      play(relayBase .. '/voice/' .. id .. '.wav')
      notice('RACE CONTROL', 'Voice message', C.accent, 8)
    end
  elseif op == OP.PENALTY and a == mySid then
    if not penalties[m.id] then
      local p = { type = m.kind, seconds = m.v1, reason = tostring(m.text or ''), status = PSTATUS.to_serve,
        issuedLap = me.lapCount, deadline = me.lapCount + (m.t > 0 and m.t or 3), at = clock, stopped = 0 }
      if m.kind ~= PENALTY.drive_through and m.kind ~= PENALTY.stop_go then p.status = PSTATUS.applied end
      penalties[m.id] = p
      play('penalty.mp3')
    end
  elseif op == OP.PENALTY_UPDATE and penalties[m.id] then
    local p = penalties[m.id]
    p.status = m.kind
    if m.kind == PSTATUS.converted then p.seconds = m.v1 end
    p.changedAt = clock
  elseif op == OP.DECISION and myReports[m.id] then
    if m.kind == 2 then notice('UNDER INVESTIGATION', 'Your incident is being reviewed by the stewards', C.yellow, 10, 'message.mp3')
    elseif m.kind == 3 then notice('NO FURTHER ACTION', 'Stewards reviewed your incident', C.green, 8)
    elseif m.kind == 5 then notice('RACING INCIDENT', 'No further action', C.green, 8) end
  end
end

local function setup()
  if rc then return end
  rc = ac.OnlineEvent({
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
    pcall(onRc, sender, { op = m.op, kind = m.kind, a = m.a, b = m.b, id = m.id, v1 = m.v1, v2 = m.v2, t = m.t, text = tostring(m.text or '') })
  end, ac.SharedNamespace.Shared)

  flagCh = ac.OnlineEvent({
    ac.StructItem.key('egt3flag_v1'),
    state = ac.StructItem.uint8(),
    speed = ac.StructItem.int16(),
    id = ac.StructItem.int32(),
    text = ac.StructItem.string(60),
  }, function(_, m)
    if m.state == flag.state and m.id == flag.id then return end
    flag = { state = m.state, speed = m.speed, id = m.id, since = clock, text = tostring(m.text or '') }
    local sound = (m.state == FLAG.green) and 'green.mp3' or (m.state >= FLAG.sc and m.state <= FLAG.sc_pace) and 'sc.mp3' or 'fcy.mp3'
    play(sound)
  end, ac.SharedNamespace.Shared)

  hello = ac.OnlineEvent({
    ac.StructItem.key('egt3hello_v1'),
    role = ac.StructItem.uint8(),
    version = ac.StructItem.int16(),
    name = ac.StructItem.string(32),
  }, function() end, ac.SharedNamespace.Shared)

  outq[#outq + 1] = { ch = hello, data = { role = ROLE_DRIVER, version = VERSION, name = ac.getDriverName(0) or '' }, rep = true }
end

local function send(data)
  outq[#outq + 1] = { ch = rc, data = data }
end

local function pump(dt)
  gap = gap - dt
  if gap > 0 or #outq == 0 then return end
  local item = outq[1]
  local ok, sent = pcall(item.ch, item.data, item.rep or nil)
  if not ok or sent then table.remove(outq, 1) end
  gap = ac.getSim().directMessagingAvailable and 0.05 or 0.25
end

local function report(kind, otherIndex, v1, text)
  local id = nextId()
  myReports[id] = true
  local other = -1
  if otherIndex and otherIndex >= 0 then
    local o = ac.getCar(otherIndex)
    other = o and o.sessionID or -1
  end
  send({ op = OP.REPORT, kind = kind, a = mySid, b = other, id = id, v1 = math.floor(v1 or 0), v2 = math.floor(me.splinePosition * 10000),
    t = math.floor(ac.getSim().currentSessionTime), text = text or '' })
end

-- ---------------------------------------------------------------- own car detection

local hist = {}
local histAcc = 0
local pendingHit = nil
local spinCd, stopFor, stopReported = 0, 0, false
local fast = { over = 0, max = 0, cd = 0 }
local lane = { inLane = false, stopped = false, stoppedFor = 0 }
local collided, collidedWith = false, 0
local lapDone, pitLap = nil, false

-- collidedWith is read in the callback: it is cleared soon after
local hitAt = {}               -- car index -> when it last collided with something
ac.onCarCollision(-1, function(i)
  hitAt[i] = clock
  if i ~= 0 then
    -- the other half of a hit of mine that looked like a wall
    local h, o = pendingHit, ac.getCar(i)
    if h and not h.other and o and clock - h.at < 0.3 and not o.isInPitlane and o.position:distance(ac.getCar(0).position) < 7 then
      h.other = i
      h.closing = (ac.getCar(0).velocity - o.velocity):length() * 3.6
    end
    return
  end
  collided = true
  collidedWith = ac.getCar(0).collidedWith or 0
end)
-- in and out laps don't count as track limits: AC may mark them invalid for the pit lane alone
ac.onLapCompleted(0, function(_, _, _, _, laps)
  lapDone = { laps = laps or 0, pitLap = pitLap, at = clock }
  pitLap = false
end)

local function carSize(c)
  local s = c.aabbSize
  if s and s.x > 1 and s.x < 4 and s.z > 2 and s.z < 10 then return s.x, s.z end
  return 2, 4.7
end

-- Do the two cars' outlines meet? (same check as rc.lua)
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

-- Which car I hit, or nil for a wall.
local function otherCar(with)
  if with ~= 0 then
    local near, nearD = nil, 12
    for _, cand in ipairs({ with - 1, with }) do
      local o = cand > 0 and ac.getCar(cand) or nil
      local dist = o and o.position:distance(me.position) or math.huge
      if dist < nearD then near, nearD = cand, dist end
    end
    if near then return near end
  end
  local best, bestD = nil, math.huge
  for k = 1, ac.getSim().carsCount - 1 do
    local o = ac.getCar(k)
    if o and o.isConnected and not o.isInPitlane then
      local dist = o.position:distance(me.position)
      local both = hitAt[k] and clock - hitAt[k] < 0.3 and dist < 7 -- it hit something right next to me, right now
      if dist < bestD and (both or carsTouch(me, o)) then best, bestD = k, dist end
    end
  end
  return best
end

local function speedAgo(s)
  local idx = #hist - math.floor(s / 0.1)
  if idx < 1 then idx = 1 end
  return hist[idx] or me.speedKmh
end

local function detect(dt)
  local sim = ac.getSim()
  histAcc = histAcc + dt
  if histAcc >= 0.1 then
    histAcc = 0
    hist[#hist + 1] = me.speedKmh
    if #hist > 12 then table.remove(hist, 1) end
  end
  if sim.isReplayActive then collided = false; lapDone = nil; return end
  if me.isInPitlane then pitLap = true end
  -- track limits: only laps AC itself marks invalid (the callback's cut count is 1 for clean laps too)
  if lapDone and clock - lapDone.at > 0.5 then
    if me.isLastLapValid == false and not lapDone.pitLap then report(KIND.cut, -1, 1, 'Lap ' .. tostring(lapDone.laps) .. ' invalidated') end
    lapDone = nil
  end
  local racing = sim.isSessionStarted and not sim.isSessionFinished

  if collided then
    collided = false
    if not me.isInPitlane and not pendingHit then
      local o = otherCar(collidedWith)
      local closing = 0
      if o then closing = (me.velocity - ac.getCar(o).velocity):length() * 3.6 end
      pendingHit = { at = clock, other = o, pre = math.max(speedAgo(0.3), me.speedKmh), closing = closing }
    end
  end
  if pendingHit and clock - pendingHit.at > 0.5 then
    local h = pendingHit
    pendingHit = nil
    local lost = h.pre - me.speedKmh
    if h.other then
      -- severity: the bigger of closing speed and speed I lost
      report(KIND.contact, h.other, math.max(h.closing, lost) * 10)
    elseif lost > 15 then
      report(KIND.wall, -1, lost * 10)
    end
  end

  if racing and not me.isInPitlane then
    spinCd = math.max(0, spinCd - dt)
    if me.speedKmh > 25 and spinCd == 0 then
      local v = vec3(me.velocity.x, 0, me.velocity.z)
      local l = vec3(me.look.x, 0, me.look.z)
      if v:length() > 0.1 and v:normalize():dot(l:normalize()) < -0.17 then
        spinCd = 8
        report(KIND.spin, -1, me.speedKmh * 10)
      end
    end
    if me.speedKmh < 3 and not me.isRaceFinished then
      stopFor = stopFor + dt
      if stopFor > 4 and not stopReported then stopReported = true; report(KIND.stopped, -1, 0) end
    elseif me.speedKmh > 30 then
      stopFor, stopReported = 0, false
    end
  end

  -- speeding while neutralised
  fast.cd = math.max(0, fast.cd - dt)
  local limit = flag.speed or 0
  if limit > 0 and flag.state ~= FLAG.green and flag.state ~= FLAG.red and not me.isInPitlane and clock - flag.since > 8 then
    if me.speedKmh > limit + 3 then
      fast.over = fast.over + dt
      fast.max = math.max(fast.max, me.speedKmh)
      if fast.over > 2 and fast.cd == 0 then
        report(KIND.speeding, -1, fast.max * 10, string.format('%d km/h, limit %d', math.floor(fast.max), limit))
        fast.cd, fast.over, fast.max = 15, 0, 0
      end
    else
      fast.over = math.max(0, fast.over - dt)
    end
  end

  -- serving penalties in the pit lane
  if me.isInPitlane and not lane.inLane then lane = { inLane = true, stopped = false, stoppedFor = 0, enteredAt = clock } end
  if lane.inLane and me.isInPitlane and me.speedKmh < 1 then lane.stopped = true; lane.stoppedFor = lane.stoppedFor + dt end
  if lane.inLane and not me.isInPitlane then
    lane.inLane = false
    for id, p in pairs(penalties) do
      if p.status == PSTATUS.to_serve and lane.enteredAt >= p.at then
        local ok = (p.type == PENALTY.drive_through and not lane.stopped) or (p.type == PENALTY.stop_go and lane.stoppedFor >= p.seconds)
        if ok then
          p.status = PSTATUS.served
          p.changedAt = clock
          send({ op = OP.PENALTY_UPDATE, kind = PSTATUS.served, a = mySid, b = -1, id = id, v1 = 0, v2 = 0, t = math.floor(sim.currentSessionTime), text = '' })
        end
      end
    end
  end
end

-- ---------------------------------------------------------------- drawing

local function flagColor(state)
  if state == FLAG.green then return C.green end
  if state == FLAG.red then return C.red end
  return C.yellow
end

local function panel(p1, p2, stripe)
  ui.drawRectFilled(p1, p2, C.panel, 4)
  ui.drawRectFilled(p1, vec2(p1.x + 8, p2.y), stripe, 4)
end

local function drawFlag(x, y, w)
  local showGreen = flag.state == FLAG.green and clock - flag.since < 6 and flag.since > 0
  if flag.state == FLAG.green and not showGreen then return y end
  local h = 74
  local col = flagColor(flag.state)
  panel(vec2(x, y), vec2(x + w, y + h), col)
  ui.dwriteDrawTextClipped(FLAG_TEXT[flag.state] or 'RACE CONTROL', 26, vec2(x + 24, y + 6), vec2(x + w - 150, y + 40), ui.Alignment.Start, ui.Alignment.Center, false, col)
  local hint = flag.text ~= '' and flag.text or FLAG_HINT[flag.state] or ''
  ui.dwriteDrawTextClipped(hint, 15, vec2(x + 24, y + 40), vec2(x + w - 150, y + h - 6), ui.Alignment.Start, ui.Alignment.Center, false, C.text)
  if (flag.speed or 0) > 0 and flag.state ~= FLAG.green then
    local over = me.speedKmh > flag.speed + 3
    ui.dwriteDrawTextClipped(string.format('%d', math.floor(me.speedKmh)), 30, vec2(x + w - 140, y + 4), vec2(x + w - 16, y + 44), ui.Alignment.End, ui.Alignment.Center, false, over and C.red or C.text)
    ui.dwriteDrawTextClipped('LIMIT ' .. flag.speed .. ' KM/H', 13, vec2(x + w - 160, y + 44), vec2(x + w - 16, y + h - 6), ui.Alignment.End, ui.Alignment.Center, false, over and C.red or C.muted)
  end
  return y + h + 8
end

local function drawPenalties(x, y, w)
  for _, p in pairs(penalties) do
    local recent = p.changedAt and clock - p.changedAt < 8
    local show = p.status == PSTATUS.to_serve or clock - p.at < 12 or recent
    if show and p.status ~= PSTATUS.revoked then
      local h = 70
      panel(vec2(x, y), vec2(x + w, y + h), p.type == PENALTY.warning and C.yellow or C.accent)
      local title = PENALTY_TEXT[p.type] or 'PENALTY'
      if p.type == PENALTY.time then title = p.seconds .. ' SECOND ' .. title
      elseif p.type == PENALTY.stop_go then title = p.seconds .. ' SECOND ' .. title
      elseif p.type == PENALTY.positions then title = p.seconds .. ' PLACE ' .. title end
      ui.dwriteDrawTextClipped(title, 22, vec2(x + 24, y + 6), vec2(x + w - 16, y + 36), ui.Alignment.Start, ui.Alignment.Center, false, C.white)
      local line = p.reason
      if p.status == PSTATUS.to_serve then
        local left = math.max(0, p.deadline - me.lapCount)
        line = string.format('%s%sServe in the pit lane within %d lap%s', p.reason, p.reason ~= '' and ' · ' or '', left, left == 1 and '' or 's')
      elseif p.status == PSTATUS.served then line = 'Served. Thank you.'
      elseif p.status == PSTATUS.converted then line = 'Not served: converted to ' .. p.seconds .. ' seconds' end
      ui.dwriteDrawTextClipped(line, 15, vec2(x + 24, y + 36), vec2(x + w - 16, y + h - 6), ui.Alignment.Start, ui.Alignment.Center, false, C.text)
      y = y + h + 8
    end
  end
  return y
end

local function drawNotices(x, y, w)
  for k = #notices, 1, -1 do
    if notices[k].untilT < clock then table.remove(notices, k) end
  end
  for _, n in ipairs(notices) do
    local h = 58
    panel(vec2(x, y), vec2(x + w, y + h), n.color)
    ui.dwriteDrawTextClipped(n.title, 14, vec2(x + 24, y + 4), vec2(x + w - 16, y + 24), ui.Alignment.Start, ui.Alignment.Center, false, n.color)
    ui.dwriteDrawTextClipped(n.text, 16, vec2(x + 24, y + 24), vec2(x + w - 16, y + h - 4), ui.Alignment.Start, ui.Alignment.Center, false, C.text)
    y = y + h + 8
  end
  return y
end

-- ---------------------------------------------------------------- callbacks

function script.update(dt)
  clock = clock + dt
  local ok, err = pcall(function()
    me = ac.getCar(0)
    mySid = me.sessionID
    setup()
    pump(dt)
    detect(dt)
  end)
  if not ok then ac.debug('egt3 race control', err) end
end

function script.drawUI()
  local pushed = false
  local ok, err = pcall(function()
    local size = ac.getUI().windowSize
    local w = 560
    local x = math.floor((size.x - w) / 2)
    local y = math.floor(size.y * 0.09)
    ui.pushDWriteFont('Segoe UI;Weight=Bold')
    pushed = true
    y = drawFlag(x, y, w)
    y = drawPenalties(x, y, w)
    drawNotices(x, y, w)
  end)
  if pushed then ui.popDWriteFont() end
  if not ok then ac.debug('egt3 race control draw', err) end
end
