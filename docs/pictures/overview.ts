// The picture at the top of the README: the two packages a server takes, and what leaves the server.
// `basalt-ui diagram docs/pictures/overview.ts --out docs/pictures` writes the light and dark SVG files beside it.

export const overview = {
  id: 'overview',
  title: 'basalt-config and basalt-server under one server',
  height: 370,
  nodes: {
    standard: { label: 'The standard', sub: 'exact pins, one Elysia release', tone: 'zone' },
    config: { label: 'basalt-config', sub: 'lint, format, tsconfig, pins' },
    server: { label: 'basalt-server', sub: 'telemetry, health, test kit' },
    app: { label: 'Your server', sub: 'Elysia routes, Effect services', tone: 'accent' },
    checks: { label: 'make check', sub: 'lint, types, doctor, tests' },
    traces: { label: 'Traces', sub: 'OTLP to a collector' },
  },
  scenes: [
    {
      title: 'One server, two packages',
      text: 'basalt-config gives the lint, the format, the tsconfig and the tool pins. basalt-server gives the telemetry, the health and the test kit. The server runs its checks and sends its traces.',
      at: {
        standard: [14, 14, 452, 130],
        config: [30, 64, 186, 66],
        server: [264, 64, 186, 66],
        app: [130, 190, 220, 60],
        checks: [30, 290, 186, 60],
        traces: [264, 290, 186, 60],
      },
      edges: ['config>server', 'config>app', 'server>app', 'app>checks', 'app>traces'],
    },
  ],
}
