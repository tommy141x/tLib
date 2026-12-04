-- An Xbox pad's left stick resting off-centre must not navigate the open menu.
--
-- The engine's press threshold on an analogue axis is low, so IsDisabledControlJustPressed
-- answers true for a deflection a player did not make; the consumer then plays its row
-- sound and the player sees a sound fire with nothing bound. Asserted as an outcome:
-- what the menu EMITTED for a given deflection, not which native was called.

_TLIB_IS_FIVEM = true

local deflection = 0
local emitted = {}
local clock = 0

-- The engine's own edge, modelled as it behaves on a stick: any deflection past a low
-- threshold reads as a press. Still answered here, so the suite fails if the menu goes
-- back to asking.
local engineWasDown = {}
local function engineDown(control)
    if control == 174 or control == 189 then return deflection > 0.1 end
    return false
end

Platform = {
    now = function() return clock end,
    wait = function() coroutine.yield() end,
    createThread = function(fn) Platform.thread = coroutine.create(fn) end,
}

PlayerPedId = function() return 1 end
IsEntityDead = function() return false end
IsPauseMenuActive = function() return false end
IsScreenFadedOut = function() return false end
IsNuiFocused = function() return false end
IsPedInAnyVehicle = function() return false end
IsInputDisabled = function() return false end -- a gamepad is the last input seen
IsControlPressed = function() return false end
DisableControlAction = function() end
SetNuiFocus = function() end
SetNuiFocusKeepInput = function() end
GetDisabledControlNormal = function(_, control)
    if control == 174 or control == 189 then return deflection end
    return 0
end
IsDisabledControlPressed = function(_, control) return engineDown(control) end
IsDisabledControlJustPressed = function(_, control)
    local down = engineDown(control)
    local was = engineWasDown[control] == true
    engineWasDown[control] = down
    return down and not was
end
IsDisabledControlJustReleased = function() return false end

dofile('client/lib/menu/input.lua')
MenuInput.bindSender(function(kind, value)
    if kind == 'navigate' then emitted[#emitted + 1] = value end
end)

local function frame(ms)
    clock = clock + (ms or 16)
    assert(coroutine.resume(Platform.thread))
end

MenuInput.setVisible(true, function() end)
-- The first frame primes the sampler and lifts the open suppression.
frame()
frame()

-- Stick at rest, then drifting: both are below the deadzone and both are silence.
deflection = 0
for _ = 1, 5 do frame() end
assert(#emitted == 0, 'a centred stick navigated the menu')

deflection = 0.3
for _ = 1, 5 do frame() end
assert(#emitted == 0,
    ('a stick drifting to %.1f navigated the menu %d time(s)'):format(deflection, #emitted))

-- A real push still moves the row, once, and then waits out the repeat delay.
deflection = 1.0
frame()
assert(#emitted == 1 and emitted[1] == 'left',
    ('pushing the stick emitted %d event(s): %s'):format(#emitted, table.concat(emitted, ',')))
frame()
assert(#emitted == 1, 'one push repeated before the hold delay')
frame(500)
assert(#emitted == 2 and emitted[2] == 'left', 'a held direction never repeated')

-- Released back into the drift band is a release, so the next push is a fresh press.
deflection = 0.2
frame()
local before = #emitted
deflection = 1.0
frame()
assert(#emitted == before + 1, 'a second push after release did not register')

-- A host that cannot read a magnitude keeps the engine's edge. Treating the absent native
-- as a deflection of zero left the menu with NO directional navigation on such a host --
-- every press silently dropped, which is a worse failure than the drift being removed.
GetDisabledControlNormal = nil
deflection = 0
MenuInput.setVisible(false)
MenuInput.setVisible(true, function() end)
frame()
frame()
emitted = {}
deflection = 0.3 -- past the engine's own threshold, inside the deadzone
frame()
assert(#emitted == 1 and emitted[1] == 'left',
    ('a host without GetDisabledControlNormal emitted %d event(s): %s')
        :format(#emitted, table.concat(emitted, ',')))

print('PASS: an analogue stick inside the deadzone does not navigate the menu')
