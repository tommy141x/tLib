-- Run from tLib root: bunx --bun --package fengari-node-cli fengari scripts/run-lua-suite.lua tests/lua/healthcheck-unresolved.lua
--
-- An address that is not resolved YET is the normal state at boot: a consumer fires its
-- wait event with whatever it holds and fires it again once detection answers. Two
-- unrelated customers screenshotted tLib's complaint about the first value as their own
-- fault, on servers that were fine. So the oracle here is what reaches the CONSOLE, not
-- which branch ran.

local realPrint = print
local passed = 0
local function test(name, fn)
    local ok, err = pcall(fn)
    print = realPrint
    if not ok then
        realPrint('FAIL ' .. name .. ': ' .. tostring(err))
        error('suite failed', 0)
    end
    passed = passed + 1
    realPrint('PASS ' .. name)
end

--- Cooperative host with a virtual clock. `fire` pushes a value through the wait event.
local function host()
    local clock, jobs = 0, {}
    local h = { printed = {}, handlers = {} }

    _ENV.GetGameTimer = function() return clock end
    _ENV.CreateThread = function(fn) jobs[#jobs + 1] = { at = clock, thread = coroutine.create(fn) } end
    _ENV.Wait = function(ms) return coroutine.yield(ms) end
    _ENV.promise = { new = function()
        local p = { done = false }
        function p:resolve(value) self.done, self.value = true, value end
        return p
    end }
    _ENV.Citizen = { Await = function(p)
        while not p.done do coroutine.yield(5) end
        return p.value
    end }
    _ENV.PerformHttpRequest = function(_, cb)
        h.requests = (h.requests or 0) + 1
        CreateThread(function()
            Wait(10)
            cb(200, '{"ok":true}', { Date = 'x' })
        end)
    end
    _ENV.AddEventHandler = function(name, fn) h.handlers[name] = fn end
    print = function(line) h.printed[#h.printed + 1] = tostring(line) end

    --- Drain every job due at or before `until_`, leaving later ones pending.
    function h.runUntil(until_)
        while true do
            table.sort(jobs, function(a, b) return a.at < b.at end)
            if not jobs[1] or jobs[1].at > until_ then break end
            local job = table.remove(jobs, 1)
            clock = math.max(clock, job.at)
            local ok, delay = coroutine.resume(job.thread)
            assert(ok, delay)
            if coroutine.status(job.thread) ~= 'dead' then
                job.at = clock + (delay or 0)
                jobs[#jobs + 1] = job
            end
        end
        clock = math.max(clock, until_)
    end

    function h.lines()
        local joined = {}
        for i, line in ipairs(h.printed) do joined[i] = line end
        return table.concat(joined, '\n')
    end
    return h
end

local healthcheck = assert(loadfile('shared/imports/healthcheck/server.lua'))

local function start(h)
    local results = {}
    healthcheck()({
        waitEvent = 'serverAddressResolved',
        delay = 0,
        retries = 0,
        timeout = 8000,
        steps = { { name = 'reachable', path = '/api/health' } },
        callback = function(r) results[#results + 1] = r end,
    })
    return results, assert(h.handlers.serverAddressResolved, 'no wait-event handler was registered')
end

test('an unresolved address followed by a real one says nothing at all', function()
    local h = host()
    local results, fire = start(h)
    fire('fivem://local')
    h.runUntil(5000)
    fire('http://198.18.0.9:30120')
    h.runUntil(120000)
    assert(#results == 1 and results[1].success, 'the real address never ran the check')
    assert(#h.printed == 0, 'a healthy boot printed: ' .. h.lines())
end)

test('an address that never resolves is one plain line, after the grace, naming the value', function()
    local h = host()
    local results, fire = start(h)
    fire('fivem://local')
    h.runUntil(5000)
    assert(#h.printed == 0, 'the line was printed before the grace elapsed: ' .. h.lines())
    fire('/')
    h.runUntil(120000)
    assert(#results == 0, 'a check ran against an address that cannot be dialled')
    assert(#h.printed == 1, ('expected one line, got %d: %s'):format(#h.printed, h.lines()))
    local line = h.printed[1]
    assert(line:find('healthcheck: not run', 1, true), line)
    assert(not line:find('^3', 1, true) and not line:find('^1', 1, true),
        'a benign line must not be coloured as a warning: ' .. line)
end)

realPrint(('PASS: %d healthcheck unresolved-address checks'):format(passed))
