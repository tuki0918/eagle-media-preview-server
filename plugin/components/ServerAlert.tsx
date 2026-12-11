import { AlertIcon } from "./Icons";

export function ServerAlert({ title, message, action }: { title: string; message: string; action?: { label: string; onClick: () => void; disabled?: boolean } }) {
  return (
    <div className="flex items-start gap-3 rounded-2xl border border-[#f3cdca] bg-[#fff5f4] px-4 py-3 text-[#8f231c]" role="alert">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[#fbe4e1]">
        <AlertIcon className="h-4 w-4" />
      </span>
      <div className="min-w-0">
        <p className="m-0 text-[13px] font-semibold leading-snug">{title}</p>
        <p className="mb-0 mt-1 break-words text-[12px] leading-relaxed">{message}</p>
        {action ? (
          <button className="mt-2 h-7 rounded-lg border border-[#f3cdca] bg-white px-2.5 text-[11.5px] font-medium text-[#8f231c] hover:bg-[#fbe4e1] disabled:cursor-not-allowed disabled:opacity-45" type="button" disabled={action.disabled} onClick={action.onClick}>{action.label}</button>
        ) : null}
      </div>
    </div>
  );
}

export function ServerStartAlert({ message, port }: { message?: string; port?: number | string }) {
  const reason = message?.replace(/^not started:\s*/i, "").trim();
  if (reason && /\bEADDRINUSE\b|^port in use\b/i.test(reason)) {
    const boundPort = reason.match(/:(\d+)\s*$/)?.[1] || port;
    const hint = /the Eagle plugin may be running/i.test(reason)
      ? " The Media Preview Server plugin in Eagle may be using this port."
      : "";
    return (
      <ServerAlert
        title={boundPort ? `Port ${boundPort} is already in use` : "The port is already in use"}
        message={`Stop the other server or choose a different port in Settings → General.${hint}`}
      />
    );
  }
  return <ServerAlert title="Could not start the server" message={reason || "Try starting the server again."} />;
}
