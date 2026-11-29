/// <reference lib="webworker" />
import { handleMeshRequest, type MeshRequest } from './meshWorkerCore';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<MeshRequest>) => {
  const { response, transfer } = handleMeshRequest(event.data);
  scope.postMessage(response, transfer);
};
