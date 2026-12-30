import type { TranslatorBudget } from "../lib/translator-budget";
import {
  buildNestedExecRepairPlan,
  findUniqueCurrentTurnExecDeclaration,
  repairNestedExecCallsInPayload,
  type CurrentTurnExecDeclaration,
  type NestedExecRepairPlan,
} from "../responses/nested-exec-call-repair";
import { repairNestedExecAdapterEvents } from "../responses/nested-exec-adapter-events";
import type { AdapterEvent } from "../types";
import {
  sseDataPayload,
  type SseBlockRewrite,
} from "./sse-payload-rewrite";
import {
  collectDeclaredNamelessClientCallTypes,
  collectDeclaredWireToolNames,
  currentTurnWireToolCatalogBody,
  hasExplicitWireToolCatalog,
} from "./responses-undeclared-tool-guard";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseBlock(block: string): Record<string, unknown> | undefined {
  const payload = sseDataPayload(block);
  if (payload === null || payload === "[DONE]") return undefined;
  try {
    const parsed: unknown = JSON.parse(payload);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function candidateName(name: unknown, plan: NestedExecRepairPlan): string | undefined {
  if (name === "web__run" && plan.repairWebRun) return "web__run";
  if (name === "functions.exec" && plan.repairFunctionsExec) return "functions.exec";
  return undefined;
}

export function eventIdentity(payload: Record<string, unknown>): {
  itemId?: string;
  outerItemId?: string;
  innerItemId?: string;
  itemIdConflict?: true;
  outputIndex?: number;
} {
  const item = isPlainObject(payload.item) ? payload.item : undefined;
  const outerItemId = typeof payload.item_id === "string" ? payload.item_id : undefined;
  const innerItemId = typeof item?.id === "string" ? item.id : undefined;
  const itemId = outerItemId ?? innerItemId;
  const outputIndex = typeof payload.output_index === "number" && Number.isInteger(payload.output_index)
    ? payload.output_index
    : undefined;
  return {
    ...(itemId !== undefined ? { itemId } : {}),
    ...(outerItemId !== undefined ? { outerItemId } : {}),
    ...(innerItemId !== undefined ? { innerItemId } : {}),
    ...(outerItemId !== undefined && innerItemId !== undefined && outerItemId !== innerItemId
      ? { itemIdConflict: true as const }
      : {}),
    ...(outputIndex !== undefined ? { outputIndex } : {}),
  };
}

export function identityKey(identity: { itemId?: string; outputIndex?: number }): string | undefined {
  if (identity.itemId !== undefined) return `id:${identity.itemId}`;
  if (identity.outputIndex !== undefined) return `index:${identity.outputIndex}`;
  return undefined;
}

export type NestedExecRepairCoordinator = Readonly<{
  stageCacheCandidate(response: unknown, remember: (response: unknown) => void): void;
  markClientCommitted(): void;
  reject(): void;
  dispose(): void;
}>;

function createNestedExecRepairCoordinator(
  budget?: TranslatorBudget,
): NestedExecRepairCoordinator {
  let state: "pending" | "committed" | "rejected" = "pending";
  let staged: { response: unknown; remember: (response: unknown) => void; bytes: number } | undefined;

  const releaseStage = (): void => {
    if (!staged) return;
    if (staged.bytes > 0) budget?.releaseRetained(staged.bytes, { kind: "retained_collectors" });
    staged = undefined;
  };
  const commitStage = (): void => {
    if (state !== "committed" || !staged) return;
    const current = staged;
    staged = undefined;
    if (current.bytes > 0) budget?.releaseRetained(current.bytes, { kind: "retained_collectors" });
    current.remember(current.response);
  };

  return {
    stageCacheCandidate(response, remember) {
      if (state === "rejected") return;
      releaseStage();
      const bytes = Buffer.byteLength(JSON.stringify(response), "utf8");
      try {
        if (bytes > 0) budget?.chargeRetained(bytes, { kind: "retained_collectors" });
      } catch {
        state = "rejected";
        return;
      }
      staged = { response, remember, bytes };
      commitStage();
    },
    markClientCommitted() {
      if (state === "rejected") return;
      state = "committed";
      commitStage();
    },
    reject() {
      if (state === "rejected") return;
      state = "rejected";
      releaseStage();
    },
    dispose() {
      if (state === "pending") {
        state = "rejected";
        releaseStage();
      }
    },
  };
}

export function terminalType(type: unknown): boolean {
  return type === "response.completed" || type === "response.incomplete" || type === "response.failed";
}

type NestedExecInspectionDecision = Readonly<{
  action: "defer" | "inspect" | "reject";
  value?: unknown;
}>;

type NestedExecInspectionState = Readonly<{
  notePayload(payload: unknown): NestedExecInspectionDecision;
  prepareResponseForCache(response: unknown): NestedExecInspectionDecision;
  dispose(): void;
}>;

function createNestedExecInspectionState(
  plan: NestedExecRepairPlan,
  coordinator: NestedExecRepairCoordinator,
  budget?: TranslatorBudget,
): NestedExecInspectionState {
  const pending = new Map<string, { itemId?: string; outputIndex?: number }>();
  const completed = new Map<string, { item: Record<string, unknown>; outputIndex: number; bytes: number }>();
  let disposed = false;

  const releaseCompleted = (): void => {
    let bytes = 0;
    for (const entry of completed.values()) bytes += entry.bytes;
    if (bytes > 0) budget?.releaseRetained(bytes, { kind: "retained_collectors" });
    completed.clear();
  };
  const reject = (): NestedExecInspectionDecision => {
    coordinator.reject();
    pending.clear();
    releaseCompleted();
    return { action: "reject" };
  };

  return {
    notePayload(payload) {
      if (disposed || !isPlainObject(payload)) return { action: "inspect", value: payload };
      if (payload.type === "response.output_item.added" && isPlainObject(payload.item)
        && candidateName(payload.item.name, plan)) {
        const identity = eventIdentity(payload);
        const key = identityKey(identity);
        if (!key || pending.has(key)) return reject();
        pending.set(key, identity);
        return { action: "defer" };
      }
      const identity = eventIdentity(payload);
      const key = identityKey(identity);
      const candidate = key ? pending.get(key) : identity.outputIndex !== undefined
        ? [...pending.values()].find(entry => entry.outputIndex === identity.outputIndex)
        : undefined;
      if ((payload.type === "response.function_call_arguments.delta"
        || payload.type === "response.function_call_arguments.done") && candidate) {
        return { action: "defer" };
      }
      if (payload.type === "response.output_item.done" && candidate && isPlainObject(payload.item)) {
        const repaired = repairNestedExecCallsInPayload(payload, plan);
        if (repaired.outcome !== "repaired" || !isPlainObject(repaired.value)
          || !isPlainObject(repaired.value.item)) return reject();
        const outputIndex = identity.outputIndex ?? 0;
        const bytes = Buffer.byteLength(JSON.stringify(repaired.value.item), "utf8");
        try {
          if (bytes > 0) budget?.chargeRetained(bytes, { kind: "retained_collectors" });
        } catch {
          return reject();
        }
        const candidateKey = [...pending.entries()].find(([, entry]) => entry === candidate)?.[0] ?? key!;
        pending.delete(candidateKey);
        completed.set(candidateKey, { item: repaired.value.item, outputIndex, bytes });
        return { action: "inspect", value: repaired.value };
      }
      if (terminalType(payload.type)) {
        if (pending.size > 0) return reject();
        const repaired = repairNestedExecCallsInPayload(payload, plan);
        if (repaired.outcome === "rejected") return reject();
        return { action: "inspect", value: repaired.value };
      }
      return { action: "inspect", value: payload };
    },
    prepareResponseForCache(response) {
      if (disposed || pending.size > 0 || !isPlainObject(response)) return reject();
      const repaired = repairNestedExecCallsInPayload(response, plan);
      if (repaired.outcome === "rejected" || !isPlainObject(repaired.value)) return reject();
      const next: Record<string, unknown> = { ...repaired.value };
      const output = Array.isArray(next.output) ? [...next.output] : [];
      const ids = new Set(output.filter(isPlainObject).map(item => item.id).filter((id): id is string => typeof id === "string"));
      for (const entry of [...completed.values()].sort((left, right) => left.outputIndex - right.outputIndex)) {
        if (typeof entry.item.id === "string" && ids.has(entry.item.id)) continue;
        output.splice(Math.min(entry.outputIndex, output.length), 0, entry.item);
      }
      next.output = output;
      releaseCompleted();
      return { action: "inspect", value: next };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (pending.size > 0) coordinator.reject();
      pending.clear();
      releaseCompleted();
    },
  };
}

export function createNestedExecClientOutcomeBlockRewrite(
  coordinator: NestedExecRepairCoordinator,
): SseBlockRewrite {
  const rewrite: SseBlockRewrite = (block: string) => {
    const payloadText = sseDataPayload(block);
    const payload = parseBlock(block);
    if (payload && (payload.type === "response.completed" || payload.type === "response.incomplete")) {
      coordinator.markClientCommitted();
    } else if (payload && payload.type === "response.failed") {
      coordinator.reject();
    } else if (payloadText === "[DONE]") {
      // A prior canonical terminal owns the decision; DONE alone never commits.
    }
    return [block];
  };
  rewrite.dispose = () => coordinator.dispose();
  return rewrite;
}

/** Client tool-catalog facts plus the adapter-event repair plan derived from them. */
type NestedExecAdapterEventRepair = Readonly<{
  clientToolAuthorizationBody: unknown;
  clientExplicitWireToolCatalog: boolean;
  clientDeclaredWireToolNames: ReadonlySet<string>;
  clientDeclaredNamelessCallTypes: ReadonlySet<string>;
  currentTurnExecDeclaration: CurrentTurnExecDeclaration | undefined;
  plan: NestedExecRepairPlan | undefined;
  repairSource: (source: AsyncIterable<AdapterEvent>) => AsyncIterable<AdapterEvent>;
  repairBatch: (events: AdapterEvent[]) => Promise<AdapterEvent[]>;
}>;

export function createNestedExecAdapterEventRepair(args: {
  rawBody: unknown;
  replayPrefixLength: number;
  isPassthrough: boolean;
  translatorBudget: TranslatorBudget;
}): NestedExecAdapterEventRepair {
  const clientToolAuthorizationBody = currentTurnWireToolCatalogBody(args.rawBody, args.replayPrefixLength);
  const clientExplicitWireToolCatalog = hasExplicitWireToolCatalog(clientToolAuthorizationBody);
  const clientDeclaredWireToolNames = collectDeclaredWireToolNames(clientToolAuthorizationBody);
  const clientDeclaredNamelessCallTypes = collectDeclaredNamelessClientCallTypes(clientToolAuthorizationBody);
  const currentTurnExecDeclaration = findUniqueCurrentTurnExecDeclaration(clientToolAuthorizationBody);
  const plan = !args.isPassthrough && currentTurnExecDeclaration && clientDeclaredWireToolNames.has("exec")
    ? buildNestedExecRepairPlan({
        execIsDeclaredOnWire: true,
        directlyDeclaredWireNames: clientDeclaredWireToolNames,
      })
    : undefined;
  const repairSource = (source: AsyncIterable<AdapterEvent>): AsyncIterable<AdapterEvent> =>
    plan ? repairNestedExecAdapterEvents(source, plan, args.translatorBudget) : source;
  const repairBatch = async (events: AdapterEvent[]): Promise<AdapterEvent[]> => {
    if (!plan) return events;
    const repaired: AdapterEvent[] = [];
    for await (const event of repairNestedExecAdapterEvents(
      (async function* () { yield* events; })(),
      plan,
      args.translatorBudget,
    )) repaired.push(event);
    return repaired;
  };
  return {
    clientToolAuthorizationBody,
    clientExplicitWireToolCatalog,
    clientDeclaredWireToolNames,
    clientDeclaredNamelessCallTypes,
    currentTurnExecDeclaration,
    plan,
    repairSource,
    repairBatch,
  };
}

/** Passthrough-side nested-exec repair trio: plan + coordinator + inspection state. */
type NestedExecPassthroughRepair = Readonly<{
  plan: NestedExecRepairPlan | undefined;
  coordinator: NestedExecRepairCoordinator | undefined;
  inspection: NestedExecInspectionState | undefined;
}>;

export function createNestedExecPassthroughRepair(args: {
  clientToolAuthorizationBody: unknown;
  execWasLowered: boolean;
  clientDeclaredWireToolNames: ReadonlySet<string>;
  translatorBudget: TranslatorBudget;
}): NestedExecPassthroughRepair {
  const currentTurnExecDeclaration = findUniqueCurrentTurnExecDeclaration(args.clientToolAuthorizationBody);
  const plan = buildNestedExecRepairPlan({
    execWasLowered: args.execWasLowered && currentTurnExecDeclaration?.kind === "custom",
    execIsDeclaredOnWire: currentTurnExecDeclaration?.kind === "function"
      && args.clientDeclaredWireToolNames.has("exec"),
    directlyDeclaredWireNames: args.clientDeclaredWireToolNames,
  });
  const coordinator = plan ? createNestedExecRepairCoordinator(args.translatorBudget) : undefined;
  const inspection = plan && coordinator
    ? createNestedExecInspectionState(plan, coordinator, args.translatorBudget)
    : undefined;
  return { plan, coordinator, inspection };
}
