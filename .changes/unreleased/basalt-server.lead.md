# Counters count from the first event

Counters and histograms now leave as changes (delta temporality), so what a new process counts before its first export reaches the store. A dashboard or query that reads a counter's growth between two samples has to sum the points instead; HyperDX's `increase` does so on its own. A drain step that is meant to take long declares `expectedMs` and no longer warns.
