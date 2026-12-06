import React, { useEffect, useState } from "react";
import { AlertTriangle, ShieldCheck, X, Lock } from "lucide-react";
import { ConfirmationOptions } from "../types";

interface ConfirmDialogProps {
  options: ConfirmationOptions;
  onConfirm: (password?: string) => Promise<boolean>;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  options,
  onConfirm,
  onCancel,
}) => {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel]);

  const submit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    setError("");
    setBusy(true);
    try {
      const accepted = await onConfirm();
      if (!accepted) {
        setError("The action was not confirmed.");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" role="presentation">
      <div
        className={`modal-card ${options.danger ? "modal-danger" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
      >
        <div className="modal-header">
          <div className={`modal-icon ${options.danger ? "danger" : ""}`}>
            {options.danger ? <AlertTriangle size={20} /> : <ShieldCheck size={20} />}
          </div>
          <h3 id="confirm-title" className="modal-title">
            {options.title}
          </h3>
          <button
            type="button"
            className="modal-close"
            onClick={onCancel}
            disabled={busy}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {options.description && (
          <p className="modal-description">{options.description}</p>
        )}

        {options.details && options.details.length > 0 && (
          <div className="confirm-details">
            {options.details.map((detail) => (
              <div className="confirm-detail-row" key={detail.label}>
                <span className="confirm-detail-label">{detail.label}</span>
                <span
                  className={`confirm-detail-value ${detail.mono ? "mono" : ""} ${
                    detail.danger ? "danger" : ""
                  }`}
                >
                  {detail.value}
                </span>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={submit}>
          {options.requirePassword && (
            <div
              className="inline-alert info"
              style={{ marginTop: 16 }}
            >
              <Lock size={14} />
              <span>
                A secure system password window will open after you continue.
              </span>
            </div>
          )}

          {error && <div className="modal-error">{error}</div>}

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onCancel}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="submit"
              className={`btn ${options.danger ? "btn-danger" : "btn-primary"}`}
              disabled={busy}
            >
              {busy ? "Opening…" : options.confirmLabel ?? "Confirm"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
