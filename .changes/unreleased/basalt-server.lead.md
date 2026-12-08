# Browser OTLP relay and a Node test kit

createOtlpSender now relays the OTLP body a route received from a browser: it caps the size (`maxBodyBytes`), passes a compressed body on with its `content-encoding` and takes JSON as bytes, and no header of the client goes upstream. The new `basalt-server/test/node` gives a Node process such as a Playwright suite `freePort` and `startTestCluster`. A server that switches exhaustively over the send result handles the new `too_large` outcome. The lint preset no longer collides with basalt-ui's plugin; its one rule is now basalt-server/serve-port-zero.
