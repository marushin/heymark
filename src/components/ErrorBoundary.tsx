import React from "react";
import { useVaultStore } from "../store/useVaultStore";
import "../styles/explorer.css";

/** Keeps a crash in one part from blanking the window, and saves what was being edited. */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("Render error:", error, info.componentStack);
    void this.save();
  }

  private async save() {
    try {
      await useVaultStore.getState().flushPendingSave();
    } catch (e) {
      console.error("Could not save after a render error:", e);
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="error-boundary" role="alert">
        <h2>화면을 표시하는 중 오류가 발생했습니다</h2>
        <p className="dialog-text">편집하던 내용은 저장을 시도했습니다. 다시 시도해도 같으면 앱을 다시 불러오세요.</p>
        <pre>{error.message}</pre>
        <div className="dialog-actions">
          <button className="dialog-btn primary" onClick={() => this.setState({ error: null })}>다시 시도</button>
          <button className="dialog-btn" onClick={() => void this.save().then(() => window.location.reload())}>
            앱 다시 불러오기
          </button>
        </div>
      </div>
    );
  }
}
