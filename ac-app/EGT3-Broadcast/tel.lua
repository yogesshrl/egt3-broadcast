-- eGT3 telemetry. Loaded by EGT3-Broadcast.lua.
--
-- While the hub says recording is on, every connected car is sampled and sent to it; the hub cuts the samples into laps
-- and saves them (server/telemetry.js). Nothing is sampled while recording is off.
--
-- Online, AC only knows what the server passes on about other drivers: position, speed, throttle, steering, gear, rpm
-- and whether the brake lights are on. Pedal pressure for the brake exists for your own car and AI cars only, so both
-- are sent and the hub works out per lap which one is real.

local TEL = {}

local RATE = 20           -- samples per second and car; servers pass on roughly that many updates
local toHub = function() end
local status = { on = false, laps = 0, cars = 0, error = '' } -- the hub's state, for the window
local acc = 0

-- A number the hub can read. Missing, NaN or infinite becomes false: a hole would break the list, NaN the whole message.
local function num(v, d)
  if type(v) ~= 'number' or v ~= v or v == math.huge or v == -math.huge then return false end
  local m = 10 ^ (d or 0)
  return math.floor(v * m + 0.5) / m
end

-- Keep the order in step with COLS in server/telemetry.js.
local function sample(i, c)
  local g, p = c.acceleration, c.position
  return {
    i, c.lapCount, num(c.splinePosition, 5), num(c.speedKmh, 1), num(c.gas * 100), num(c.brake * 100),
    c.brakeLightsActive and 1 or 0, num(c.steer), num(c.gear), num(c.rpm), num(g.x, 2), num(g.z, 2),
    num(p.x, 1), num(p.z, 1), c.isInPitlane and 1 or 0,
  }
end

function TEL.init(send) toHub = send end

function TEL.handle(msg)
  if msg.type ~= 'tel' then return false end
  status.on = msg.on == true
  status.laps = tonumber(msg.laps) or 0
  status.cars = tonumber(msg.cars) or 0
  status.error = type(msg.error) == 'string' and msg.error or ''
  return true
end

function TEL.update(dt, linked)
  if not linked then status.on = false end -- the hub says it again when it's back
  if not status.on then return end
  acc = acc + dt
  if acc < 1 / RATE then return end
  acc = math.min(acc - 1 / RATE, 1 / RATE) -- keeps the average rate right without catching up after a stutter
  local sim = ac.getSim()
  if sim.isReplayActive or sim.isPaused then return end -- cars show the replay, not the race
  local cars = {}
  -- a field this CSP version doesn't have must not take the live timing down with it: stop recording and say why
  local ok, err = pcall(function()
    for i = 0, sim.carsCount - 1 do
      local c = ac.getCar(i)
      if c and c.isConnected and not c.isHidingLabels then cars[#cars + 1] = sample(i, c) end
    end
  end)
  if not ok then
    status.on = false
    toHub({ type = 'tel-ask', on = false, error = tostring(err) })
  elseif #cars > 0 then
    toHub({ type = 'tel-data', t = sim.time, c = cars })
  end
end

function TEL.window(linked)
  ui.text('Telemetry')
  if not linked then
    ui.textColored('Waiting for the overlay server', rgbm(1, 0.7, 0.25, 1))
    return
  end
  if status.on then
    ui.textColored(string.format('RECORDING %d cars, %d laps saved', status.cars, status.laps), rgbm(1, 0.45, 0.35, 1))
  else
    ui.text('Not recording')
  end
  if ui.button(status.on and 'Stop recording' or 'Record all drivers') then toHub({ type = 'tel-ask', on = not status.on }) end
  if status.error ~= '' then ui.textWrapped('Telemetry: ' .. status.error) end
end

return TEL
