import { useLayoutEffect, useRef, useState } from "react";
import type { Batch } from "./types";
import { request } from "./api";
import { detail, pathFor } from "./shared";

// A reversal changes status and vouchers without advancing the submission
// revision. Re-read at download time, even if the initial screen was current.
export function useCheckedExport<T extends Batch | Batch[]>(
  batch: T,
  scope = "",
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const pending = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    setBusy(false);
    setError("");
    setStale(false);
    return () => {
      pending.current = null;
    };
  }, [batch, scope]);

  async function run(save: (current: T) => void) {
    if (pending.current || stale) return;
    const token = Symbol();
    pending.current = token;
    setBusy(true);
    setError("");
    try {
      const latest = await request<T>(
        Array.isArray(batch) ? "/api/batches" : pathFor(batch, "snapshot"),
      );
      if (token !== pending.current) return;
      // The list is ordered by insertion. A newly imported batch can change
      // a total even if every row already on screen is still current.
      const before = Array.isArray(batch) ? batch : [batch];
      const after = Array.isArray(latest) ? latest : [latest];
      if (
        before.length !== after.length ||
        before.some((old, index) => {
          const row = after[index];
          return (
            !row ||
            row.id !== old.id ||
            row.status !== old.status ||
            row.revision !== old.revision ||
            !row.evidence_version ||
            row.evidence_version !== old.evidence_version
          );
        })
      ) {
        setStale(true);
        setError("批次状态或单据已变更，已停止导出。请刷新账套后重新核对。");
        return;
      }
      save(latest);
    } catch (e) {
      if (token === pending.current) setError(detail(e));
    } finally {
      if (token === pending.current) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  return { run, busy, error, stale };
}
