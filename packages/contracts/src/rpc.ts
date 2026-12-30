import { z } from 'zod';

export const RPC_METHODS = [
  'workspace.info',
  'vault.info',
  'vault.list',
  'vault.create',
  'vault.update',
  'vault.export',
  'matters.list',
  'matters.get',
  'matters.create',
  'matters.createSample',
  'matters.updatePolicy',
  'matters.rounds',
  'matters.learnFromEdit',
  'threads.list',
  'threads.get',
  'threads.create',
  'runs.start',
  'runs.cancel',
  'runs.batch',
  'runs.cancelBatch',
  'approvals.list',
  'approvals.decide',
  'providers.probe',
  'providers.configure',
  'providers.setDefault',
  'providers.test',
  'evals.scoreboard',
  'evals.record',
  'evals.suite',
  'evals.generate',
  'evals.run',
  'evals.cancel',
  'evals.lastRun',
  'evals.addCustomCase',
  'connectors.list',
  'connectors.toggle',
  'connectors.setSecret',
  'connectors.oauthStart',
  'connectors.disconnect',
  'connectors.cloudList',
  'connectors.cloudImport',
  'mcp.list',
  'mcp.add',
  'mcp.remove',
  'mcp.toggle',
  'mcp.reconnect',
  'documents.extract',
  'documents.redline',
  'documents.compare',
  'documents.diffRounds',
  'documents.check',
  'documents.brackets',
  'documents.restraint',
  'documents.executionPackage',
  'documents.exportBrief',
  'documents.dealsetCheck',
  'documents.provenance',
  'ledger.list',
  'ledger.record',
  'ledger.updateObligation',
  'ledger.updateContractStatus',
  'ledger.query',
  'docket.sweep',
  'playbook.importCreate',
  'playbook.importGet',
  'playbook.importAddWorkspaceFile',
  'playbook.importLoadSample',
  'playbook.importRemoveFile',
  'playbook.importStart',
  'playbook.importCancel',
  'playbook.importCreateSlip',
  'playbook.importDiscard',
] as const;

export const RpcMethod = z.enum(RPC_METHODS);
export type RpcMethod = z.infer<typeof RpcMethod>;

export const RpcRequest = z.object({
  id: z.string(),
  method: RpcMethod,
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequest>;

export const RpcResponse = z.discriminatedUnion('ok', [
  z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.string(), ok: z.literal(false), code: z.string(), message: z.string() }),
]);
export type RpcResponse = z.infer<typeof RpcResponse>;

export const RpcNotification = z.object({
  event: z.string(),
  payload: z.unknown(),
});
export type RpcNotification = z.infer<typeof RpcNotification>;
