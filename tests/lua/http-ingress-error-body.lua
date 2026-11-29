-- server/sv_http_ingress.lua: what a browser receives when the app behind the
-- door answers 4xx/5xx.
--
-- FXServer's http client reports a non-2xx through `errorData`, formatted
-- "HTTP %d%s" -- status, then ": " and the body -- with `data` nil and an empty
-- header table. Measured on the FeatherPanel test server 2026-11-29: a wrong
-- admin password through :30120/tRadio/admin/auth came back as
--   HTTP 401: {"error":"Invalid password"}
-- with no Content-Type, and the admin panel showed a JSON parse error instead
-- of the reason. These assertions pin the bytes and headers the browser gets.

local rawassert = assert
local function assert(condition, message) return rawassert(condition, message) end

local handler = nil
local callback = nil

SetHttpHandler = function(fn) handler = fn end
GetCurrentResourceName = function() return 'tRadio' end
GetConvar = function(_, default) return default end
CreateThread = function() end
Wait = function() end
PerformHttpRequest = function(_target, cb) callback = cb end

exports = {
    tLib = {
        ResolveHttpIngress = function(_self, _method, path)
            return { kind = 'upstream', host = '127.0.0.1', port = 30120, path = path, prefix = '/tRadio' }
        end,
    },
}

dofile('server/sv_http_ingress.lua')
assert(type(handler) == 'function', 'the file registers an HTTP handler on load')

--- One GET through the door, answered upstream with the given callback arguments.
local function relay(status, data, headers, errorData)
    callback = nil
    local got = {}
    handler({
        method = 'GET',
        path = '/admin/auth',
        headers = {},
        address = '203.0.113.7',
        setDataHandler = function() end,
    }, {
        writeHead = function(s, h) got.status, got.headers = s, h end,
        send = function(b) got.body = b end,
    })
    assert(type(callback) == 'function', 'the request reached PerformHttpRequest')
    callback(status, data, headers, errorData)
    return got
end

local function header(headers, name)
    for k, v in pairs(headers or {}) do
        if tostring(k):lower() == name then return tostring(v) end
    end
    return nil
end

-- The case that broke the login: a JSON 401 arrives as FXServer's error string.
local got = relay(401, nil, {}, 'HTTP 401: {"error":"Invalid password"}')
assert(got.status == 401, 'the upstream status is kept, got ' .. tostring(got.status))
assert(got.body == '{"error":"Invalid password"}',
    'the body is what the app sent, without the "HTTP 401: " prefix; got ' .. tostring(got.body))
assert(header(got.headers, 'content-type') == 'application/json; charset=utf-8',
    'a JSON error body is labelled JSON, since FXServer dropped the upstream Content-Type')

-- A 500 with a text body keeps its text, labelled as text.
got = relay(500, nil, {}, 'HTTP 500: Internal server error')
assert(got.status == 500 and got.body == 'Internal server error', 'a text 5xx body is unwrapped too')
assert(header(got.headers, 'content-type') == 'text/plain; charset=utf-8', 'and labelled as text')

-- A 404 with no body is a real answer, not a dead upstream: it must stay a 404,
-- not turn into tLib's 502 because the unwrapped body and the headers are empty.
got = relay(404, nil, {}, 'HTTP 404')
assert(got.status == 404, 'an empty-bodied 404 stays 404, got ' .. tostring(got.status))
assert(got.body == '', 'with an empty body')

-- If FXServer ever does pass headers on an error, the app's own Content-Type wins.
got = relay(403, nil, { ['Content-Type'] = 'application/problem+json' }, 'HTTP 403: {"error":"demo"}')
assert(got.body == '{"error":"demo"}', 'the body is unwrapped when headers are present as well')
assert(header(got.headers, 'content-type') == 'application/problem+json', 'and the upstream Content-Type is kept')

-- Untouched paths: a 2xx body and a refused connection behave as before.
got = relay(200, '{"ok":true}', { ['Content-Type'] = 'application/json' }, nil)
assert(got.status == 200 and got.body == '{"ok":true}', 'a 200 is relayed byte for byte')

got = relay(200, nil, {}, '')
assert(got.status == 502, 'a refused connection (200, empty body, no headers) is still a 502')

print('http-ingress-error-body: ok')
