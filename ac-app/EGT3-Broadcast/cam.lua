-- eGT3 cameras. Loaded by EGT3-Broadcast.lua.
--
-- The hub decides (an operator's click, a key, or the automatic director in server/cameras.js); this file makes AC do it
-- and reports back which camera is really on, so the panel never shows a camera that didn't take.
--
-- A shot is a short name:
--   tv:0..n  trackside TV cameras (a track can have several sets)      heli     helicopter
--   chase, far, bonnet, bumper, dash                                  cockpit  driver's view
--   car:0..n the car's own F6 cameras                                 free     free camera (F7)
--   lookback, drone, orbit   eGT3's own cameras, moved by this script

local CAM = {}

local DRIVABLE = { chase = 0, far = 1, bonnet = 2, bumper = 3, dash = 4 }
local DRIVABLE_NAME = { [0] = 'chase', [1] = 'far', [2] = 'bonnet', [3] = 'bumper', [4] = 'dash' }
local OWN = { lookback = true, drone = true, orbit = true }

local toHub = function() end
local config = { auto = false, autoCam = false, keys = false, hold = false, now = '' } -- the hub's state, for the window
local want = nil          -- { shot, car, left }: what we're still making AC do
local own = nil           -- { kind, car, holder, t, dir } while one of our own cameras is on
local before = nil        -- what was on air before a replay took the camera
local lastError = ''

-- ---------------------------------------------------------------- our own cameras

local function release()
  if own then
    pcall(function() own.holder:dispose() end)
    own = nil
  end
end

local function carHeight(c)
  local s = c.aabbSize
  return s and s.y > 0.8 and s.y < 3 and s.y or 1.3
end

local function carLength(c)
  local s = c.aabbSize
  return s and s.z > 2 and s.z < 10 and s.z or 4.7
end

-- the nearest car behind, close enough to be in the picture
local function carBehind(c)
  local best, bestD = nil, 40
  for i = 0, ac.getSim().carsCount - 1 do
    local o = i ~= c.index and ac.getCar(i) or nil
    if o and o.isConnected and not o.isInPitlane then
      local rel = o.position - c.position
      local dist = rel:length()
      if dist < bestD and dist > 1 and rel:dot(c.look) < -0.5 * dist then best, bestD = o, dist end
    end
  end
  return best
end

-- Directions are smoothed, positions are not: at 250 km/h a smoothed position would fall metres behind the car.
local function smooth(from, to, dt, rate)
  if not from then return to:clone() end
  local k = 1 - math.exp(-dt * rate)
  local v = from + (to - from) * k
  if v:length() < 0.01 then return to:clone() end
  return v:normalize()
end

local OWN_UPDATE = {
  -- on the roof, facing backwards: the car that is attacking
  lookback = function(o, c, dt)
    local pos = c.position + c.up * (carHeight(c) + 0.25) - c.look * (carLength(c) * 0.12)
    local dir = c.look * -1 - c.up * 0.06
    local rival = carBehind(c)
    if rival then
      local to = (rival.position + rival.up * 0.6 - pos):normalize()
      dir = dir + to * 1.5
    end
    o.dir = smooth(o.dir, dir:normalize(), dt, 5)
    return pos, o.dir, c.up, 42
  end,
  -- behind and above, level with the horizon, turning a little later than the car does
  drone = function(o, c, dt)
    local flat = vec3(c.look.x, 0, c.look.z)
    o.dir = smooth(o.dir, flat:length() > 0.1 and flat:normalize() or vec3(0, 0, 1), dt, 2.2)
    local pos = c.position - o.dir * 10.5 + vec3(0, 4.2 + math.sin(o.t * 0.35) * 0.5, 0)
    return pos, (c.position + o.dir * 4 - pos):normalize(), vec3(0, 1, 0), 48
  end,
  -- slowly around a car standing on the grid
  orbit = function(o, c)
    local a = 0.7 + o.t * 0.16
    local pos = c.position + c.look * (math.cos(a) * 6) + c.side * (math.sin(a) * 4.6) + vec3(0, 1.5, 0)
    return pos, (c.position + vec3(0, 0.55, 0) - pos):normalize(), vec3(0, 1, 0), 40
  end,
}

local function startOwn(kind, car)
  if own and own.holder:active() then
    if own.kind ~= kind or own.car ~= car then own.kind, own.car, own.t, own.dir, own.mode = kind, car, 0, nil, nil end
    return true
  end
  own = nil
  local holder, err = ac.grabCamera('eGT3 ' .. kind)
  if not holder then
    lastError = 'camera is used by another app: ' .. tostring(err)
    return false
  end
  holder.ownShare = 1
  own = { kind = kind, car = car, holder = holder, t = 0, dir = nil }
  return true
end

local function updateOwn(dt)
  if not own then return end
  local c = ac.getCar(own.car)
  if not c or not own.holder:active() then release(); return end
  own.t = own.t + dt
  -- AC's own camera and driver keys still work: once things have settled, a change there means the operator took over
  local sim = ac.getSim()
  if own.t > 0.5 and not own.mode then own.mode, own.focus = sim.cameraMode, sim.focusedCar end
  if own.mode and sim.cameraMode ~= own.mode then release(); return end
  if own.mode and sim.focusedCar ~= own.focus then
    own.focus = sim.focusedCar
    if sim.focusedCar >= 0 and sim.focusedCar ~= own.car then own.car, own.t, own.dir, own.mode = sim.focusedCar, 0, nil, nil; return end
  end
  local pos, look, up, fov = OWN_UPDATE[own.kind](own, c, dt)
  local h = own.holder
  h.transform.position = pos
  h.transform.look = look
  h.transform.up = up
  h.fov = fov
  h.ownShare = 1
end

-- ---------------------------------------------------------------- AC's cameras

-- Which shot is really on, from AC's own state.
function CAM.current()
  if own then return own.kind end
  local sim = ac.getSim()
  local m = sim.cameraMode
  if m == ac.CameraMode.Cockpit then return 'cockpit' end
  if m == ac.CameraMode.Car then return 'car:' .. sim.carCameraIndex end
  if m == ac.CameraMode.Drivable then return DRIVABLE_NAME[sim.driveableCameraMode] or 'chase' end
  if m == ac.CameraMode.Track then return 'tv:' .. sim.trackCamerasSet end
  if m == ac.CameraMode.Helicopter then return 'heli' end
  if m == ac.CameraMode.Free then return 'free' end
  return 'other'
end

function CAM.focus() return own and own.car or ac.getSim().focusedCar end

local function setShot(shot)
  local name, arg = shot:match('^(%a+):?(%d*)$')
  arg = tonumber(arg) or 0
  if DRIVABLE[name] then
    ac.setCurrentCamera(ac.CameraMode.Drivable)
    ac.setCurrentDrivableCamera(DRIVABLE[name])
  elseif name == 'tv' then
    ac.setCurrentTrackCamera(arg)
    ac.setCurrentCamera(ac.CameraMode.Track)
  elseif name == 'heli' then ac.setCurrentCamera(ac.CameraMode.Helicopter)
  elseif name == 'cockpit' then ac.setCurrentCamera(ac.CameraMode.Cockpit)
  elseif name == 'car' then
    ac.setCurrentCamera(ac.CameraMode.Car)
    ac.setCurrentCarCamera(arg)
  elseif name == 'free' then ac.setCurrentCamera(ac.CameraMode.Free)
  end
end

local function valid(shot)
  if type(shot) ~= 'string' then return false end
  local name = shot:match('^(%a+):?%d*$')
  return name ~= nil and (OWN[name] or DRIVABLE[name] or name == 'tv' or name == 'heli' or name == 'cockpit' or name == 'car' or name == 'free') and true or false
end

-- Put a shot and/or a car on air. nil keeps what is on.
function CAM.take(shot, car)
  local c = type(car) == 'number' and ac.getCar(car) or nil
  if c and not c.isConnected then c = nil end
  car = c and car or nil
  if shot ~= nil and not valid(shot) then return end
  if not shot and own then shot = own.kind end
  if shot and OWN[shot] then
    local target = car or CAM.focus()
    if target < 0 then target = 0 end
    if ac.getSim().focusedCar ~= target then ac.focusCar(target) end
    want = nil
    if startOwn(shot, target) then return end
    shot = 'chase' -- another app has the camera
  end
  release()
  want = { shot = shot, car = car, left = 1.5, every = 0 }
end

-- AC can drop a change made while it is still leaving another camera, so it is asked again until it took (1.5 s at most).
local function updateWant(dt)
  if not want then return end
  want.left = want.left - dt
  want.every = want.every - dt
  if want.every > 0 then return end
  want.every = 0.1
  local carOk = not want.car or ac.getSim().focusedCar == want.car
  local shotOk = not want.shot or CAM.current() == want.shot
  if (carOk and shotOk) or want.left <= 0 then want = nil; return end
  if not carOk then ac.focusCar(want.car) end
  if not shotOk then setShot(want.shot) end
end

-- ---------------------------------------------------------------- replays borrow the camera

function CAM.lend()
  if not before then before = { shot = CAM.current(), car = CAM.focus() } end
  want = nil
  release()
end

function CAM.giveBack()
  if not before then return end
  local b = before
  before = nil
  CAM.take(valid(b.shot) and b.shot or nil, b.car)
end

-- ---------------------------------------------------------------- keys (numeric keypad, off until switched on)

local KEYS = {
  { ui.KeyIndex.NumPad7, 'tv' }, { ui.KeyIndex.NumPad8, 'heli' }, { ui.KeyIndex.NumPad9, 'drone' },
  { ui.KeyIndex.NumPad4, 'chase' }, { ui.KeyIndex.NumPad5, 'cockpit' }, { ui.KeyIndex.NumPad6, 'lookback' },
  { ui.KeyIndex.NumPad1, 'bonnet' }, { ui.KeyIndex.NumPad2, 'bumper' }, { ui.KeyIndex.NumPad3, 'car' },
}

-- pressing TV or F6 again goes to the next set
local function nextOf(name)
  local sim = ac.getSim()
  local cur = CAM.current()
  if name == 'tv' then
    local n = math.max(1, sim.trackCamerasSetsCount)
    return 'tv:' .. (cur:sub(1, 3) == 'tv:' and (sim.trackCamerasSet + 1) % n or sim.trackCamerasSet)
  elseif name == 'car' then
    local c = ac.getCar(math.max(0, CAM.focus()))
    local n = math.max(1, c and c.carCamerasCount or 1)
    return 'car:' .. (cur:sub(1, 4) == 'car:' and (sim.carCameraIndex + 1) % n or 0)
  end
  return name
end

local function ask(msg)
  msg.type = 'cam-ask'
  toHub(msg)
end

local function updateKeys()
  if not config.keys or ac.getUI().wantCaptureKeyboard then return end
  for _, k in ipairs(KEYS) do
    if ac.isKeyPressed(k[1]) then ask({ shot = nextOf(k[2]) }) end
  end
  if ac.isKeyPressed(ui.KeyIndex.NumPad0) then ask({ auto = 'toggle' }) end
  if ac.isKeyPressed(ui.KeyIndex.Add) then ask({ step = 1 }) end
  if ac.isKeyPressed(ui.KeyIndex.Subtract) then ask({ step = -1 }) end
end

-- ---------------------------------------------------------------- app window

local WINDOW = {
  { { 'tv', 'TV' }, { 'heli', 'Helicopter' }, { 'drone', 'Drone' } },
  { { 'chase', 'Chase' }, { 'far', 'Chase far' }, { 'lookback', 'Look back' } },
  { { 'cockpit', 'Cockpit' }, { 'bonnet', 'Bonnet' }, { 'bumper', 'Bumper' } },
  { { 'dash', 'Dash' }, { 'car', 'F6 car' }, { 'orbit', 'Grid orbit' } },
}

function CAM.window(linked)
  if not linked then ui.text('Waiting for the eGT3 server...'); return end
  local cur = CAM.current():match('^%a+')
  local w = (ui.availableSpaceX() - 16) / 3
  for _, line in ipairs(WINDOW) do
    for k, b in ipairs(line) do
      if k > 1 then ui.sameLine(0, 8) end
      if ui.button(b[2] .. '##' .. b[1], vec2(w, 30), b[1] == cur and ui.ButtonFlags.Active or ui.ButtonFlags.None) then ask({ shot = nextOf(b[1]) }) end
    end
  end
  ui.separator()
  if ui.button('< Car ahead', vec2(w, 30)) then ask({ step = -1 }) end
  ui.sameLine(0, 8)
  if ui.button('Leader', vec2(w, 30)) then ask({ leader = true }) end
  ui.sameLine(0, 8)
  if ui.button('Car behind >', vec2(w, 30)) then ask({ step = 1 }) end
  ui.separator()
  if ui.checkbox('Automatic: choose the driver', config.auto) then ask({ autoCar = not config.auto }) end
  if ui.checkbox('Automatic: choose the camera', config.autoCam) then ask({ autoShot = not config.autoCam }) end
  if config.hold and ui.button('Your choice is held: back to automatic now', vec2(ui.availableSpaceX(), 30)) then ask({ resume = true }) end
  if ui.checkbox('Keypad keys (7 TV, 8 heli, 9 drone, 0 auto, + - car)', config.keys) then ask({ keys = not config.keys }) end
  if config.now ~= '' then ui.textWrapped(config.now) end
  if lastError ~= '' then ui.textWrapped(lastError) end
end

-- ---------------------------------------------------------------- public

function CAM.init(sendToHub) toHub = sendToHub end

function CAM.handle(msg)
  if msg.type == 'shot' then
    lastError = ''
    CAM.take(msg.shot, msg.car)
  elseif msg.type == 'cam-config' then
    config.auto, config.autoCam, config.keys = msg.auto == true, msg.autoCam == true, msg.keys == true
    config.hold, config.now = msg.hold == true, tostring(msg.now or '')
  else
    return false
  end
  return true
end

function CAM.update(dt)
  updateWant(dt)
  updateOwn(dt)
  updateKeys()
end

-- For the live frame: what is on, and what this track and car have.
function CAM.state()
  local sim = ac.getSim()
  local c = ac.getCar(math.max(0, CAM.focus()))
  return {
    shot = CAM.current(),
    sets = sim.trackCamerasSetsCount,
    carCams = c and c.carCamerasCount or 0,
    free = sim.freeCameraAllowed,
    err = lastError ~= '' and lastError or nil,
  }
end

return CAM
