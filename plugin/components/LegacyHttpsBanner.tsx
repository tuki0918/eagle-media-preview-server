import { banners } from "../remoteAccess";

const bannerButtonClassName = "h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45";

/** B1 (the removal release, held) and B2 (this release), design §7.5. */
export function LegacyHttpsBanner({ notice, disabled, onSetUpTailscale, onUseWithoutEncryption, onClose }: {
  notice: "removal_warning" | "removed";
  disabled: boolean;
  onSetUpTailscale: () => void;
  onUseWithoutEncryption: () => void;
  onClose: () => void;
}) {
  const removed = notice === "removed";
  return (
    <div className="mb-3 grid gap-2 rounded-xl border border-[#f5dfa8] bg-[#fffaeb] px-3 py-2.5 text-[12px] text-[#8a5a00]" role="note" data-testid={removed ? "bannerB1" : "bannerB2"}>
      <span>{removed ? banners.b1.message : banners.b2.message}</span>
      {removed ? <span>{banners.b1.detail}</span> : null}
      <div className="flex flex-wrap gap-2">
        <button className={bannerButtonClassName} type="button" disabled={disabled} onClick={onSetUpTailscale}>Set up Tailscale</button>
        {removed ? <button className={bannerButtonClassName} type="button" disabled={disabled} onClick={onUseWithoutEncryption}>Use without encryption…</button> : null}
        <button className={bannerButtonClassName} type="button" disabled={disabled} onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

