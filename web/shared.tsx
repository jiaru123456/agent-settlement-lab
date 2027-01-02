import { markedCsv, markedText, reportName } from "./disclosure";
import {
  X,
  ArrowRightLeft,
  CheckCircle2,
  AlertTriangle,
  CircleDashed,
} from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import type { Batch, Config, Answer } from "./types";
import type { Observed } from "./copilot";

export const roles = { preparer: "制单人", reviewer: "复核人" };
export const states = {
  draft: "待制单",
  submitted: "待复核",
  posted: "已入账",
  reversed: "已冲正",
};
export const modes: Record<Config["agent"] | Answer["mode"], string> = {
  offline: "离线演示",
  rules: "规则分析",
  fixture: "网关联调 · 模拟模型",
  live: "网关 · 实时模型",
  fallback: "降级分析",
};
export const amount = (cents: number) =>
  (cents / 100).toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
export const money = (cents: number) => "¥" + amount(cents);
export const shortDay = (day: string) =>
  Number(day.slice(5, 7)) + " 月 " + Number(day.slice(8)) + " 日";
export const detail = (e: unknown) =>
  e instanceof Error ? e.message : "操作未完成，请刷新重试";
export const pathFor = (b: Batch, action: string) =>
  "/api/batches/" + encodeURIComponent(b.id) + "/" + action;
export type View =
  "reconcile" | "journal" | "tax" | "ops" | "period" | "evaluation";
export type Mutation =
  | {
      action: "submit";
      task_id?: string;
      observed: Observed;
      revision: number;
      receipt_ids: string[];
      invoice_id: string | null;
    }
  | { action: "review"; revision: number }
  | { action: "reject" | "reverse"; revision: number; reason: string }
  | { action: "import"; csv: string };
export type Notify = (text: string, warn?: boolean) => void;
export function State({ status }: { status: Batch["status"] }) {
  return (
    <span className={"pill " + status}>
      <i />
      {states[status]}
    </span>
  );
}
export function Mark() {
  return (
    <div className="brand">
      <span>
        <ArrowRightLeft size={22} />
      </span>
      出行结算<span className="brand-en">实验室</span>
    </div>
  );
}
export function Modal({
  title,
  close,
  children,
  busy = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = ref.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="modal-top row">
        <h2>{title}</h2>
        <button
          className="icon"
          aria-label="关闭"
          onClick={close}
          disabled={busy}
        >
          <X size={17} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function Message({
  text,
  warn = false,
  busy = false,
}: {
  text: string;
  warn?: boolean;
  busy?: boolean;
}) {
  const Icon = busy ? CircleDashed : warn ? AlertTriangle : CheckCircle2;
  return (
    <div
      className={"message " + (warn ? "error" : "")}
      role={warn ? "alert" : "status"}
    >
      <Icon size={16} className={busy ? "spin" : ""} />
      {text}
    </div>
  );
}
export function download(file: string, content: string, mime = "text/csv") {
  const link = document.createElement("a");
  link.download = reportName(file);
  link.href = URL.createObjectURL(
    new Blob(
      ["\ufeff", mime === "text/plain" ? markedText(content) : content],
      { type: mime + ";charset=utf-8" },
    ),
  );
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}
export function csv(file: string, rows: (string | number | null)[][]) {
  download(file, markedCsv(rows));
}
