-- tLib's side of the diagnostics transport: the net events, and the consent
-- broadcast. Lua rather than the Node bundle because every net event in tLib is
-- registered from Lua; the event names are duplicated from
-- shared/imports/telemetry/shared.lua because no VM loads both files, and
-- tests/unit/telemetry-wiring.test.ts pins them equal.
-- Design notes: docs/internal/telemetry-consent.md.
--

local log = Logger.create('tLib/telemetry')

-- Server-local only: clients must not be able to write to the console.
AddEventHandler('tlib:diag:log', function(line, level)
    if type(line) ~= 'string' or line == '' then return end
    log(line, type(level) == 'number' and level or 2)
end)

local INGEST_EVENT = 'tlib:diag:ingest'
local CONSENT_EVENT = 'tlib:diag:consent'
local CONSENT_REQUEST_EVENT = 'tlib:diag:consentPlease'

--- Minimum milliseconds between one player's batches. The NUI and the consumer
--- client thread each flush every 15 s, so a 5 s floor accommodates both. A
--- floor, not a bucket: there is no legitimate burst to bank allowance for.
--- One gate for the batch and the consent request: asking is cheaper than
--- ingesting but still a round trip a client controls.
local ingestGate = Platform.rateLimit('telemetry:ingest', 5000)

--- The answer a client is told: only the three fields a client needs. The
--- convar's value, the queue depth and the breaker state are operator-facing
--- and stay server-side.
local function clientConsent()
    local ok, raw = pcall(function() return exports['tLib']:DiagConsent('') end)
    if not ok or type(raw) ~= 'string' or raw == '' then
        return { enabled = false, source = 'default', locked = false }
    end
    local decoded
    ok, decoded = pcall(json.decode, raw)
    if not ok or type(decoded) ~= 'table' then
        return { enabled = false, source = 'default', locked = false }
    end
    return {
        enabled = decoded.enabled == true,
        source = decoded.source or 'default',
        locked = decoded.locked == true,
        resources = decoded.resources,
    }
end

--- Tell one player, or everyone.
---@param target number|nil  nil broadcasts
function TelemetryBroadcastConsent(target)
    local payload = clientConsent()
    TriggerClientEvent(CONSENT_EVENT, target or -1, payload)
end

RegisterNetEvent(INGEST_EVENT, function(payload)
    local src = source
    if not src or src <= 0 then return end

    -- The floor is applied BEFORE the json.decode, the only expensive thing
    -- here: a limiter behind the parse still pays the parse per refused batch.
    if ingestGate(src) then return end

    if type(payload) ~= 'string' or payload == '' then return end
    -- A client-supplied string with a hard ceiling. An oversized body is
    -- dropped unparsed: a client that sends one is not running our collector.
    if #payload > 262144 then return end

    -- The bundle re-checks consent, re-limits per client and validates every
    -- dimension. Nothing here trusts the client beyond "a bounded string".
    pcall(function() exports['tLib']:DiagIngest(src, payload) end)
end)

RegisterNetEvent(CONSENT_REQUEST_EVENT, function()
    local src = source
    if not src or src <= 0 then return end
    if ingestGate(src) then return end
    TelemetryBroadcastConsent(src)
end)

-- A player who connects after the resource started gets the answer unasked, so
-- the common case needs no round trip.
AddEventHandler('playerJoining', function()
    local src = source
    if src and src > 0 then TelemetryBroadcastConsent(src) end
end)

CreateThread(function()
    -- `StudioApi.baseUrl()` is the single definition of the studio host and its
    -- normalisation, and it is Lua in tLib's shared VM. Pushing the resolved
    -- value in keeps the bundle from carrying a second copy. Re-pushed on a slow
    -- loop because the convar is a dev switch meant to change mid-session.
    while true do
        pcall(function() exports['tLib']:DiagSetBaseUrl(StudioApi.baseUrl()) end)
        Wait(60000)
    end
end)

-- Scripts that declared themselves, by folder name.
local declared = {}
local announced = {}

local DOCS = 'https://timmygstudios.com/docs/tLib/telemetry'

--- Said once per script per tLib run, and only when something will be sent.
local function announce(resource, opts)
    if announced[opts.product] then return end
    local ok, raw = pcall(function() return exports['tLib']:DiagConsent(resource) end)
    local consent = ok and type(raw) == 'string' and json.decode(raw)
    if not consent or not consent.enabled then return end
    announced[opts.product] = true
    local line = ('^5[%s]^7 Sends crash reports and a daily usage count to TIMMYG Studios. '
        .. 'No player identifiers, IPs or chat. Nothing is sent for 5 minutes after tLib starts. '
        .. 'Turn it off by setting Telemetry to false in %s.'):format(opts.name, opts.configPath)
    if opts.missing then
        line = line .. ' Your config has no Telemetry line yet, so add one next to your other settings.'
    end
    print(line)
    print(('^5[%s]^7 What is sent: %s'):format(opts.name, DOCS))
end

Platform.export('tLib', 'DeclareTelemetry', function(resource, opts)
    if type(resource) ~= 'string' or type(opts) ~= 'table' or type(opts.product) ~= 'string' then
        return false
    end
    local before = declared[resource]
    local answer = ('%s %s'):format(tostring(opts.enabled), tostring(opts.hardware))
    declared[resource] = answer
    local ok, taken = pcall(function() return exports['tLib']:DiagDeclare(resource, json.encode(opts)) end)
    if not ok or taken ~= true then return false end
    announce(resource, opts)
    if before ~= answer then TelemetryBroadcastConsent(nil) end
    return true
end)

-- A script error is printed, not thrown anywhere we could catch it, so it is
-- read off the console. Only for declared scripts, and only the error and its
-- traceback lines: whatever the script prints next is not ours to collect.
local raising = {}

local function isFrame(message)
    local plain = message:gsub('%^%d', '')
    return plain:match('^%s*>') ~= nil or plain:match('^%s*at ') ~= nil
end

local function report(resource, text)
    pcall(function() exports['tLib']:DiagConsoleError(resource, text:sub(1, 8000)) end)
end

-- The Enhanced server: one channel, "[resource] [time] [level] text" with the
-- whole traceback in the same message. A JavaScript error thrown from a timer
-- arrives as resource "js" and cannot be pinned on a script.
local function enhanced(message)
    local plain = message:gsub('\27%[[%d;]*m', '')
    local resource, level, body = plain:match('^%[([^%]]+)%] %[[%d:]+%] %[(%a+)%] (.*)$')
    if not resource or not declared[resource] then return end
    if level ~= 'critical' and not body:find('^Script Error') then return end
    SetTimeout(0, function() report(resource, body) end)
end

if type(RegisterConsoleListener) == 'function' then
    RegisterConsoleListener(function(channel, message)
        if type(message) ~= 'string' then return end
        if channel == 'async_logger' then return enhanced(message) end
        -- The legacy server: one channel per resource, frames possibly after it.
        local resource = type(channel) == 'string' and channel:match('^script:(.+)$')
        if not resource or not declared[resource] then return end
        if raising[resource] then
            if isFrame(message) and #raising[resource] < 40 then
                raising[resource][#raising[resource] + 1] = message
            end
            return
        end
        if not message:find('SCRIPT ERROR', 1, true) then return end
        raising[resource] = { message }
        SetTimeout(0, function()
            local text = table.concat(raising[resource])
            raising[resource] = nil
            report(resource, text)
        end)
    end)
end

-- The consent API. `SetTelemetryConsent`, not the bundle's `DiagSetConsent`, is
-- what a consumer must call -- this wrapper also tells already-connected
-- clients. Not permission-gated; a consumer must gate it at its own call site.
-- See docs/internal/telemetry-consent.md.
--   local c = json.decode(exports['tLib']:GetTelemetryConsent())
--   -- { enabled, source, locked, convar, convarValue, queued, transport }
--   local r = json.decode(exports['tLib']:SetTelemetryConsent(true))
--   -- { ok = true, consent = {...} }  or
--   -- { ok = false, reason = 'locked'|'write-failed', detail = '...' }
--

Platform.export('tLib', 'GetTelemetryConsent', function()
    local ok, raw = pcall(function() return exports['tLib']:DiagConsent() end)
    if ok and type(raw) == 'string' and raw ~= '' then return raw end
    return json.encode({
        enabled = false, source = 'default', locked = false,
        convar = 'tlib_telemetry', convarValue = '',
    })
end)

Platform.export('tLib', 'SetTelemetryConsent', function(enabled)
    local ok, raw = pcall(function() return exports['tLib']:DiagSetConsent(enabled == true) end)
    if not ok or type(raw) ~= 'string' then
        return json.encode({ ok = false, reason = 'threw', detail = tostring(raw) })
    end
    local decoded
    local parsed
    parsed, decoded = pcall(json.decode, raw)
    if parsed and type(decoded) == 'table' and decoded.ok then
        TelemetryBroadcastConsent(nil)
        log(('telemetry %s through SetTelemetryConsent'):format(enabled and 'ENABLED' or 'disabled'), 2)
    end
    return raw
end)

-- The operator-facing view. Deliberately a console command, not a chat one:
-- every question it answers is an operator's, and the server console is the
-- copy that survives the caller disconnecting.
RegisterCommand('tlib_telemetry_status', function(src)
    local ok, raw = pcall(function() return exports['tLib']:DiagConsent() end)
    if not ok or type(raw) ~= 'string' then
        log('telemetry status unavailable: the bundle did not answer', 4)
        return
    end
    local decoded
    ok, decoded = pcall(json.decode, raw)
    if not ok or type(decoded) ~= 'table' then
        log('telemetry status unavailable: unparseable answer', 4)
        return
    end
    local lines = {}
    for name, own in pairs(type(decoded.resources) == 'table' and decoded.resources or {}) do
        lines[#lines + 1] = ('%s: %s%s'):format(name, own.enabled and 'on' or 'off',
            own.hardware and ', with player hardware' or '')
    end
    -- Named "other scripts" because a bare "enabled: false" above "tradio: on" read as all off.
    lines[#lines + 1] = ('other scripts: %s (decided by %s%s)'):format(
        decoded.enabled and 'on' or 'off',
        tostring(decoded.source),
        decoded.locked and (' "' .. tostring(decoded.convarValue) .. '", the stored switch is ignored') or ''
    )
    if type(decoded.queued) == 'table' then
        lines[#lines + 1] = ('queued: %s events'):format(tostring(decoded.queued.events))
    end
    if type(decoded.transport) == 'table' then
        if decoded.transport.eventsParked then
            lines[#lines + 1] = ('analytics sink paused: %s'):format(decoded.transport.eventsParked)
            if type(decoded.transport.eventsRetryInSec) == 'number' then
                lines[#lines + 1] = ('retries in: %d min'):format(
                    math.floor(decoded.transport.eventsRetryInSec / 60))
            end
        end
    end
    for _, line in ipairs(lines) do
        print('[tLib/telemetry] ' .. line)
        if src and src > 0 then TriggerClientEvent('chat:addMessage', src, { args = { 'tLib', line } }) end
    end
end, true)
