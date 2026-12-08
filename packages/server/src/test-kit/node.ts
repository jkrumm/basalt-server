/**
 * `basalt-server/test/node`: the part of the test kit a Node process can use, such as a Playwright
 * worker. Node strips no types under `node_modules`, so it runs `node.mjs`, the committed bundle of
 * this file (`make node-kit`).
 */
export { startTestCluster, type TestCluster } from './cluster.ts'
export { freePort } from './port.ts'
