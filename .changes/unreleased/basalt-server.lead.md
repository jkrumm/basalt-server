# Choose what gets a request span

`requestSpan` takes `shouldTrace`, so a server keeps whole path prefixes out of its traces, and `attributes`, so it adds its own values to a span. A server that kept a local request span for either reason can delete it.
