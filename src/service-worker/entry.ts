import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { ServiceWorkerHost } from './host';
import type { WorkerRequest } from '../shared/protocols/worker';

interface InitData {
  dbPath: string;
  workspaceDir: string;
  workspaceId: string;
  parserBundlePath?: string;
}

if (!isMainThread && parentPort) {
  const data = workerData as InitData;
  const host = new ServiceWorkerHost({
    dbPath: data.dbPath,
    workspaceDir: data.workspaceDir,
    workspaceId: data.workspaceId,
    parserBundlePath: data.parserBundlePath,
    onEvent: (ev) => {
      try { parentPort?.postMessage(ev); } catch { /* closing */ }
    }
  });

  void host.startMaintenance();

  parentPort.on('message', (msg: WorkerRequest) => {
    if (!msg || msg.type !== 'request') return;
    void host.handleRequest(msg).then((res) => {
      try { parentPort?.postMessage(res); } catch { /* closing */ }
    });
  });

  parentPort.on('close', () => { void host.close(); });
}
