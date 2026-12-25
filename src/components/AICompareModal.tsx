import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';
import { DiffView } from './DiffView';
import '../styles/editor.css';

interface AICompareModalProps {
  before: string;
  after: string;
  isProcessing: boolean;
  onApply: () => void;
  onInsertBelow: () => void;
  onRegenerate: () => void;
  onCancel: () => void;
}

/** Shows an AI suggestion against the original text; nothing changes until the user picks. */
export const AICompareModal: React.FC<AICompareModalProps> = ({
  before,
  after,
  isProcessing,
  onApply,
  onInsertBelow,
  onRegenerate,
  onCancel,
}) => {
  const applyRef = useRef<HTMLButtonElement>(null);
  useEffect(() => applyRef.current?.focus(), []);

  return createPortal(
    <div
      className="ai-compare-overlay"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
        e.stopPropagation();
      }}
    >
      <div className="ai-compare-modal" role="dialog" aria-modal="true" aria-label="AI 제안 비교">
        <h3>AI 제안 비교</h3>
        <div className="ai-compare-diff" aria-busy={isProcessing}>
          <DiffView before={before} after={after} />
        </div>
        <div className="ai-compare-actions">
          {isProcessing && (
            <span className="ai-compare-status"><Loader2 className="spin" size={14} /> 다시 작성하고 있습니다...</span>
          )}
          <button onClick={onCancel}>취소</button>
          <button onClick={onRegenerate} disabled={isProcessing}>다시 생성</button>
          <button onClick={onInsertBelow} disabled={isProcessing}>아래에 삽입</button>
          <button ref={applyRef} className="primary" onClick={onApply} disabled={isProcessing}>적용</button>
        </div>
      </div>
    </div>,
    document.body
  );
};
