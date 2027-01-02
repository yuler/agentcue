export const NOTES_PANEL_CSS = `
.notes-panel {
  pointer-events: auto;
  width: 348px;
  max-width: calc(100vw - 24px);
  max-height: min(440px, calc(100vh - 110px));
  display: none;
  flex-direction: column;
  background: rgba(20, 20, 25, 0.97);
  backdrop-filter: blur(20px);
  border: 1px solid rgba(255, 255, 255, 0.13);
  border-radius: 14px;
  box-shadow: 0 18px 46px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(0, 0, 0, 0.28);
  color: #f4f4f6;
  overflow: hidden;
}
.notes-panel.open {
  display: flex;
}
.capsule-wrap.menu-below .notes-panel {
  order: 2;
}
.notes-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.notes-panel-status {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
}
.notes-panel-close {
  border: none;
  background: transparent;
  color: #a1a1aa;
  cursor: pointer;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
}
.notes-panel-close:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}
.notes-diag {
  padding: 8px 12px;
  background: rgba(255, 255, 255, 0.03);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11px;
  color: #cbd5e1;
}
.notes-diag.warn {
  background: rgba(245, 158, 11, 0.12);
  border-bottom-color: rgba(245, 158, 11, 0.25);
  color: #fde68a;
}
.notes-diag-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.notes-diag-cmd {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  background: rgba(0, 0, 0, 0.32);
  padding: 3px 6px;
  border-radius: 5px;
  color: #f8fafc;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.notes-agents-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.notes-agent-chip {
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.16);
  border: 1px solid rgba(16, 185, 129, 0.32);
  color: #6ee7b7;
}
.notes-site-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
  font-size: 11px;
  color: #cbd5e1;
}
.notes-confirm {
  padding: 10px 12px;
  background: rgba(245, 158, 11, 0.15);
  border-bottom: 1px solid rgba(245, 158, 11, 0.35);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.notes-confirm[hidden] {
  display: none;
}
.notes-confirm-title {
  font-size: 12px;
  font-weight: 600;
  color: #fde68a;
}
.notes-confirm-desc {
  font-size: 11px;
  color: #fef3c7;
  opacity: 0.9;
}
.notes-confirm-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.notes-tabs {
  display: flex;
  gap: 4px;
  padding: 8px 10px 6px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.notes-tab {
  flex: 1;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: #a1a1aa;
  padding: 5px 8px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.notes-tab:hover {
  background: rgba(255, 255, 255, 0.06);
  color: #f4f4f6;
}
.notes-tab.active {
  background: rgba(59, 130, 246, 0.18);
  border-color: rgba(59, 130, 246, 0.35);
  color: #93c5fd;
}
.notes-body {
  flex: 1;
  overflow-y: auto;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.notes-empty {
  padding: 18px 8px;
  text-align: center;
  font-size: 11.5px;
  color: #71717a;
}
.notes-card {
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid rgba(255, 255, 255, 0.09);
  padding: 8px 9px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color 120ms ease, background 120ms ease;
}
.notes-card.clickable {
  cursor: pointer;
}
.notes-card.clickable:hover {
  background: rgba(255, 255, 255, 0.08);
  border-color: rgba(255, 255, 255, 0.18);
}
.notes-card.highlighted {
  border-color: rgba(96, 165, 250, 0.7);
  background: rgba(59, 130, 246, 0.14);
}
.notes-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.notes-card-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 10.5px;
  color: #a1a1aa;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.notes-card-sel {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.notes-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
  font-family: ui-sans-serif, system-ui, sans-serif;
  flex-shrink: 0;
}
.notes-badge.draft { background: rgba(59, 130, 246, 0.24); color: #93c5fd; }
.notes-badge.detached { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
.notes-badge.pending { background: rgba(245, 158, 11, 0.22); color: #fbbf24; }
.notes-badge.acknowledged { background: rgba(14, 165, 233, 0.22); color: #7dd3fc; }
.notes-badge.resolved { background: rgba(16, 185, 129, 0.2); color: #6ee7b7; }
.notes-badge.dismissed { background: rgba(239, 68, 68, 0.22); color: #fca5a5; }
.notes-card-text {
  font-size: 12px;
  color: #f4f4f6;
  white-space: pre-wrap;
  word-break: break-word;
}
.notes-reply {
  font-size: 11px;
  color: #cbd5e1;
  background: rgba(0, 0, 0, 0.28);
  border-left: 2px solid #60a5fa;
  padding: 4px 7px;
  border-radius: 4px;
}
.notes-card-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  margin-top: 2px;
}
.notes-mini-btn {
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: #e4e4e7;
  border-radius: 6px;
  padding: 3px 7px;
  font-size: 10.5px;
  font-weight: 500;
  cursor: pointer;
}
.notes-mini-btn:hover {
  background: rgba(255, 255, 255, 0.14);
}
.notes-mini-btn.primary {
  background: #f59e0b;
  border-color: #fbbf24;
  color: #1c1917;
  font-weight: 600;
}
.notes-mini-btn.primary:hover {
  background: #fbbf24;
}
.notes-mini-btn.danger {
  color: #fca5a5;
  border-color: rgba(239, 68, 68, 0.3);
}
.notes-mini-btn.danger:hover {
  background: rgba(239, 68, 68, 0.18);
}
.notes-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 10px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(0, 0, 0, 0.18);
}
.notes-footer[hidden] {
  display: none;
}
.undo-toast {
  pointer-events: auto;
  display: none;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 999px;
  background: rgba(20, 20, 25, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.15);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  font-size: 11.5px;
  color: #f4f4f6;
}
.undo-toast.visible {
  display: inline-flex;
}
.tool-btn.notes-btn {
  width: auto;
  min-width: 32px;
  padding: 0 8px;
  gap: 4px;
}
.tool-btn.notes-btn.panel-open {
  color: #93c5fd;
  background: rgba(59, 130, 246, 0.18);
}
.notes-btn-count {
  font-size: 10.5px;
  font-weight: 700;
}
.notes-btn-count:empty {
  display: none;
}
`;
