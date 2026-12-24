// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. `createActionClient` returns a proxy that POSTs `{action, args}`
// to `./actions` and returns the typed response.
//
// `import type { Actions }` is type-only by design: the client bundle never
// pulls in any server runtime (bun:sqlite, file APIs, etc.). With
// `verbatimModuleSyntax: true`, dropping `type` is a compile error.

import type { Actions } from "../../server/src/actions";
import { createActionClient } from "@hatch/space-sdk/client";

// 加入母體第一步（加入母體綁定回傳提案）：joinUniverse /
// checkUniverseJoin 的契約型別在 client 手寫補齊，讓 client 在 server
// action 同步前也能 typecheck；server 端實作同一契約後，交集型別與
// server 型別一致、呼叫端不需改。參考資料原文不經這兩個 action
// 傳送（只傳 code/name/market/purpose）。
export type UniverseJoinPurpose = "tracking" | "research";
export type UniverseJoinStatus =
  | "ready"
  | "pending"
  | "needs_consent"
  | "failed";
export interface UniverseJoinResult {
  ok: boolean;
  status: UniverseJoinStatus;
  message: string;
}
export type UniverseJoinActions = {
  joinUniverse(args: {
    code: string;
    name: string;
    market: "US" | "TW";
    purpose: UniverseJoinPurpose;
  }): Promise<UniverseJoinResult>;
  checkUniverseJoin(args: {
    code: string;
    market: "US" | "TW";
  }): Promise<UniverseJoinResult>;
};

export const api = createActionClient<typeof Actions>() as unknown as ReturnType<
  typeof createActionClient<typeof Actions>
> &
  UniverseJoinActions;

// Re-exported for convenience so client code can do
//
//     import { api, type ApiResponse } from "./api";
//     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
//
// They are also available directly from "@hatch/space-sdk/client".
export type { ApiRequest, ApiResponse } from "@hatch/space-sdk/client";
