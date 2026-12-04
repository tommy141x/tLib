-- `wrapExport` has to wrap, because roughly 40 call sites across the estate
-- believe it does.
--
-- All three implementations — `shared/lib/adapter/shim.lua` for tLib's own VM
-- and `shared/imports/platform/{client,server}.lua` for a consumer's — were a
-- bare `exports(name, fn)`, and tRadio, tRadar, tAFK and tChirp all adopted
-- that. A Lua error inside an export body does not cross the FiveM export
-- boundary: the call returns `undefined`, the message is gone, and it
-- reappears elsewhere as `"undefined" is not valid JSON`.
--
-- The contract is "the reason survives", not "the call succeeds" — a
-- throwing export still answers nil, same as before, but the error now prints
-- under the resource and export name instead of vanishing. The multi-value
-- test covers the other half: `ok, reason` is the house return shape, and a
-- naive pcall wrapper collapses it to `ok`.

local checks = 0
local function check(value, message)
    checks = checks + 1
    assert(value, message)
end

--- A host just large enough to load one platform adapter and call what it registered.
---
--- The adapters run module-level setup (event handlers, a resource-name cache),
--- so the stubs below are what it takes to get to `wrapExport` rather than a
--- claim about any of them. Everything here is inert except `exports` and
--- `print`, which are the two this suite reads.
local function host(side)
    local env = setmetatable({}, { __index = _G })
    env._G = env
    env.printed = {}
    env.GetCurrentResourceName = function() return 'tLib' end
    env.IsDuplicityVersion = function() return side == 'server' end
    env.GetInvokingResource = function() return 'consumer' end
    env.GetGameTimer = function() return 0 end
    env.print = function(line) env.printed[#env.printed + 1] = tostring(line) end
    -- Recorded rather than inert, because an alias published under a retired
    -- resource name IS an event handler and there is nothing else to observe
    -- it by. Keyed by event name, as a list: a second handler for one name is
    -- itself a defect this suite checks for.
    env.handlers = {}
    env.AddEventHandler = function(event, fn)
        local list = env.handlers[event]
        if not list then
            list = {}
            env.handlers[event] = list
        end
        list[#list + 1] = fn
    end

    -- `exports(name, fn)` REGISTERS AN EVENT HANDLER (the engine's own
    -- `citizen/scripting/lua/scheduler.lua` does this too, ignoring any
    -- resource argument and always using the CALLING resource — why
    -- wrapExport's `resource` parameter is just a label), and this stub has
    -- to do that too or the alias tests below cannot fail.
    --
    -- This stub used to only record into `env.exported`. Publishing under the
    -- resource's OWN name never reached `env.handlers` then, so a self-alias
    -- produced exactly one handler and looked identical to a real alias --
    -- a suite with the retired name equal to the current one stayed green.
    env.exported = {}
    env.exports = function(name, fn)
        env.exported[name] = fn
        env.AddEventHandler(('__cfx_export_%s_%s'):format(env.GetCurrentResourceName(), name),
            function(setCB) setCB(fn) end)
    end
    env.RegisterNetEvent = function() end
    env.RemoveEventHandler = function() end
    env.TriggerEvent = function() end
    env.RegisterCommand = function() end
    env.RegisterKeyMapping = function() end
    env.RegisterNuiCallbackType = function() end
    env.SendNUIMessage = function() end
    env.SetNuiFocus = function() end
    env.SetNuiFocusKeepInput = function() end
    env.LoadResourceFile = function() return nil end
    env.GetConvar = function(_, fallback) return fallback end
    env.Citizen = {
        CreateThread = function() end,
        CreateThreadNow = function() end,
        Wait = function() end,
        SetTimeout = function() end,
    }
    return env
end

local SOURCES = {
    { 'shared/imports/platform/client.lua', 'client', function(env) return env.platform end },
    { 'shared/imports/platform/server.lua', 'server', function(env) return env.platform end },
}

for _, entry in ipairs(SOURCES) do
    local path, side, pick = entry[1], entry[2], entry[3]
    local env = host(side)
    local platform = assert(loadfile(path, 't', env))()
    check(type(platform.wrapExport) == 'function', path .. ': wrapExport exists')

    -- A body that throws: the call answers nil AND the reason is printed.
    platform.wrapExport('tChirp', 'IsSirenActive', function()
        error('provider cascade blew up')
    end)
    local answered = env.exported['IsSirenActive']()
    check(answered == nil, path .. ': a throwing export still answers nil')
    check(#env.printed == 1, path .. ': a throwing export prints exactly once')
    check(env.printed[1]:find('tChirp', 1, true), path .. ': the print names the resource')
    check(env.printed[1]:find('IsSirenActive', 1, true), path .. ': the print names the export')
    check(
        env.printed[1]:find('provider cascade blew up', 1, true),
        path .. ': the print carries the original message'
    )

    platform.wrapExport('tLib', 'Grant', function(a, b)
        return false, 'no permission', a + b
    end)
    local ok, reason, sum = env.exported['Grant'](2, 3)
    check(ok == false, path .. ': first return value survives')
    check(reason == 'no permission', path .. ': second return value survives')
    check(sum == 5, path .. ': third return value survives, and arguments got through')

    -- A nil in the middle of a return list is a value, not a terminator. Without
    -- `table.pack`'s `n`, `unpack` stops at the hole and the trailing value is lost.
    platform.wrapExport('tLib', 'Sparse', function() return 1, nil, 3 end)
    local one, two, three = env.exported['Sparse']()
    check(one == 1 and two == nil and three == 3, path .. ': a nil mid-list does not truncate')

    -- A successful call prints nothing. A guard that logged on every call would
    -- be worse than no guard on an export called every frame.
    check(#env.printed == 1, path .. ': a successful export prints nothing')
end

-- tLib's own VM copy. Loaded through the adapter entry so it is the real file in
-- its real order, not a hand-picked one — the two copies exist because a
-- consumer's natives must run in the consumer's VM, and they must not diverge.
do
    local env = host('client')
    env.Platform = {}
    assert(loadfile('shared/lib/adapter/shim.lua', 't', env))()
    local Platform = env.Platform
    check(type(Platform.wrapExport) == 'function', 'shim: wrapExport exists')

    Platform.wrapExport('tLib', 'Boom', function() error('inner') end)
    check(env.exported['Boom']() == nil, 'shim: a throwing export answers nil')
    check(#env.printed == 1 and env.printed[1]:find('Boom', 1, true), 'shim: the reason is printed')

    Platform.wrapExport('tLib', 'Pair', function() return false, 'why' end)
    local ok, why = env.exported['Pair']()
    check(ok == false and why == 'why', 'shim: multiple return values survive')

    -- `Platform.export` is an alias and has to inherit the guard rather than
    -- being a second, unguarded door to the same thing.
    Platform.export('tLib', 'AliasBoom', function() error('alias inner') end)
    check(env.exported['AliasBoom']() == nil, 'shim: Platform.export answers nil too')
    check(#env.printed == 2, 'shim: Platform.export is guarded, not a bypass')
end

-- publishExportsAs -- a renamed resource keeps answering its old name.
--
-- The names below are deliberately not real product names: a global
-- rename-sweep once turned every mention of an old name into the new one, so
-- these tests ended up publishing a name AS ITSELF and asserting a handler
-- appeared -- passing while unable to tell an alias from a self-alias, the
-- exact bug this section exists to catch.
--
-- `provide '<old name>'` does NOT fix a rename: on a live server it makes
-- GetResourceState report `started`, which is why it looks sufficient, while
-- the export call still fails. What works is answering
-- `__cfx_export_<resource>_<name>` -- verbatim what the engine does for a
-- resource's own exports, and what oxmysql, rpemotes and qb-policejob use
-- for their own legacy names.
--
-- The ordering is the trap this mostly guards: exports register across many
-- files and one call site registers them in a loop, so "declare the legacy
-- name first" holds on a dev machine and drops a random subset on a
-- customer's server. Both orders are tested because testing one is how that
-- ships.
local CURRENT        = 'tProduct'
local LEGACY         = 'tRetired'
local SECOND_RETIRED = 'tRetiredToo'

local function handlerFor(env, legacy, name)
    return env.handlers[('__cfx_export_%s_%s'):format(legacy, name)]
end

--- What a consumer gets back. `exports[LEGACY].Foo` TriggerEvents the name with
--- a setter; whatever the handler passes to it is the function that gets called.
local function resolve(env, legacy, name)
    local list = handlerFor(env, legacy, name)
    if not list or #list == 0 then return nil, 0 end
    local resolved
    list[1](function(fn) resolved = fn end)
    return resolved, #list
end

for _, entry in ipairs(SOURCES) do
    local path, side = entry[1], entry[2]

    -- Order A: exports first, legacy name declared afterwards.
    do
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        check(type(platform.publishExportsAs) == 'function', path .. ': publishExportsAs exists')

        platform.wrapExport(CURRENT, 'GetLightState', function(veh) return { veh = veh } end)

        -- Negative control: until the legacy name is declared there must be
        -- no handler for it, or every later check passes vacuously.
        check(
            handlerFor(env, LEGACY, 'GetLightState') == nil,
            path .. ': no legacy handler before publishExportsAs is called'
        )

        platform.publishExportsAs(LEGACY)
        local resolved = resolve(env, LEGACY, 'GetLightState')
        check(resolved ~= nil, path .. ': order A — the old name resolves after the fact')
        check(
            resolved == env.exported['GetLightState'],
            path .. ': order A — the old name resolves to the SAME function, not a copy'
        )
        check(resolved(7).veh == 7, path .. ': order A — arguments reach the body')
    end

    -- Order B: legacy name declared before any export exists. This is the one a
    -- registration loop lands in.
    do
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        platform.publishExportsAs(LEGACY)
        platform.wrapExport(CURRENT, 'AreLightsActive', function() return true end)

        local resolved = resolve(env, LEGACY, 'AreLightsActive')
        check(resolved ~= nil, path .. ': order B — an export registered later is still aliased')
        check(
            resolved == env.exported['AreLightsActive'],
            path .. ': order B — same function object'
        )
    end

    -- The alias is the WRAPPED function, so a throw via the old name is caught
    -- and reported once. Wrapping it a second time would print twice and name
    -- the wrong resource, which is why one object is shared rather than re-made.
    do
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        platform.publishExportsAs(LEGACY)
        platform.wrapExport(CURRENT, 'Boom', function() error('inner') end)

        local resolved = resolve(env, LEGACY, 'Boom')
        check(resolved() == nil, path .. ': a throw via the old name answers nil')
        check(#env.printed == 1, path .. ': a throw via the old name is reported exactly once')
        check(env.printed[1]:find(CURRENT, 1, true), path .. ': the report names the CURRENT resource')
    end

    -- Declaring the same retired name twice must not register the handler twice.
    -- Two handlers both answer, the second setter wins, and nothing visibly
    -- breaks -- which is exactly why it would survive unnoticed.
    do
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        platform.wrapExport(CURRENT, 'IsSirenActive', function() return false end)
        platform.publishExportsAs(LEGACY)
        platform.publishExportsAs(LEGACY)

        local _, count = resolve(env, LEGACY, 'IsSirenActive')
        check(count == 1, path .. ': a repeated publishExportsAs registers one handler, not two')
    end

    -- More than one retired name, because this is a general primitive and tDB
    -- needs three of them (oxmysql, mysql-async, ghmattimysql).
    do
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        platform.publishExportsAs(LEGACY)
        platform.publishExportsAs('tls')
        platform.wrapExport(CURRENT, 'GetTlsState', function() return 'state' end)

        check(resolve(env, LEGACY, 'GetTlsState') ~= nil, path .. ': first retired name answers')
        check(resolve(env, 'tls', 'GetTlsState') ~= nil, path .. ': second retired name answers')
    end

    -- Garbage in is ignored rather than registering `__cfx_export__<name>`,
    -- which would silently answer exports addressed to the empty resource.
    do
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        platform.publishExportsAs('')
        platform.publishExportsAs(nil)
        platform.wrapExport(CURRENT, 'Quiet', function() return 1 end)
        check(handlerFor(env, '', 'Quiet') == nil, path .. ': an empty legacy name registers nothing')
    end

    -- A restart must clear callers' caches for every legacy name. They drop a
    -- cached export only on on<Side>ResourceStop for the name they called, and
    -- the engine raises that with the CURRENT name, so without this every
    -- old-name caller held dead refs after a restart (seen live with tDB).
    do
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        local fired = {}
        env.TriggerEvent = function(event, arg) fired[#fired + 1] = event .. ':' .. tostring(arg) end
        local stopEvent = side == 'server' and 'onServerResourceStop' or 'onClientResourceStop'
        local function stop(resource)
            for _, fn in ipairs(env.handlers['onResourceStop'] or {}) do fn(resource) end
        end

        stop('tLib')
        check(#fired == 0, path .. ': with no legacy name, a stop raises nothing')

        platform.publishExportsAs(LEGACY)
        platform.publishExportsAs(SECOND_RETIRED)
        stop('someoneElse')
        check(#fired == 0, path .. ': another resource stopping raises nothing')

        stop('tLib')
        table.sort(fired)
        if side == 'server' then
            check(
                #fired == 2 and fired[1] == stopEvent .. ':' .. LEGACY and fired[2] == stopEvent .. ':' .. SECOND_RETIRED,
                path .. ': our stop clears callers\' caches for each legacy name: ' .. table.concat(fired, ', ')
            )
        else
            -- Raising it from a stop handler hung a client during a tLib restart; see client.lua.
            check(#fired == 0, path .. ': the client raises nothing from its own stop: ' .. table.concat(fired, ', '))
        end
    end

    -- The client clears callers' caches on START instead, one tick after the legacy
    -- name is published: that is before anyone can call the new instance through a
    -- stale ref, and nothing is being torn down then.
    if side == 'client' then
        local env = host(side)
        local platform = assert(loadfile(path, 't', env))()
        local fired, queued = {}, {}
        env.TriggerEvent = function(event, arg) fired[#fired + 1] = event .. ':' .. tostring(arg) end
        env.Citizen.SetTimeout = function(_, fn) queued[#queued + 1] = fn end

        platform.publishExportsAs(LEGACY)
        platform.publishExportsAs(LEGACY)
        check(#fired == 0, path .. ': the start-side clear is deferred, never raised inside publishExportsAs')
        check(#queued == 1, path .. ': one deferred clear per legacy name, not per call: ' .. #queued)
        for _, fn in ipairs(queued) do fn() end
        check(
            #fired == 1 and fired[1] == 'onClientResourceStop:' .. LEGACY,
            path .. ': the deferred clear names the legacy resource: ' .. table.concat(fired, ', ')
        )
    end
end

print(('PASS: %d wrapExport guard checks'):format(checks))
