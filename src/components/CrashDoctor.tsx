import { useMemo, useState } from "react";
import { diagnose } from "../lib/crashDoctor";

export default function CrashDoctor({ logs }: { logs: string[] }) {
  const findings = useMemo(() => diagnose(logs), [logs]);
  const [open, setOpen] = useState(false);
  if (!findings.length) return null;
  return (
    <div className="fixed left-3 bottom-24 z-40 max-w-[min(22rem,calc(100vw-1.5rem))]">
      {open && (
        <ul className="mb-2 max-h-[50vh] overflow-y-auto rounded-2xl border border-red-500/30 bg-black/95 p-3 text-xs text-slate-200 space-y-3">
          {findings.map((f) => (
            <li key={f.id}>
              <p className="font-bold text-red-300">{f.title}</p>
              <p>{f.fix}</p>
              <p className="mt-1 font-mono text-[10px] text-slate-500 break-all">{f.line}</p>
            </li>
          ))}
        </ul>
      )}
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="rounded-full border border-red-500/40 bg-red-950 px-4 py-2 text-xs font-bold text-red-200">
        🩺 Crash Doctor ({findings.length})
      </button>
    </div>
  );
}
