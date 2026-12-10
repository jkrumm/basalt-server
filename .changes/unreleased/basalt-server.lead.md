# Name the slow drain step and the caller

A drain now names each step that takes 500 ms or more, so a slow restart says where its seconds went. The default SSE heartbeat is 5 s instead of 15 s, inside Bun's 10 s idle timeout. `bearer` tells `onCaller` who sent a request before validation, so a refused body still has a name on its span.
