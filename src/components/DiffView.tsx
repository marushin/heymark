import React, { useMemo } from "react";
import { diffLines, DiffLine } from "../lib/diff";
import "../styles/explorer.css";

/** Unchanged lines kept around each change. */
const CONTEXT = 3;
const MARK = { same: " ", add: "+", remove: "-" } as const;

type Row = DiffLine | { type: "skip"; count: number };

const withoutLongRuns = (lines: DiffLine[]): Row[] => {
  const near = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, i) => {
    if (line.type === "same") return;
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(lines.length - 1, i + CONTEXT); j++) near[j] = true;
  });
  const rows: Row[] = [];
  lines.forEach((line, i) => {
    if (near[i]) {
      rows.push(line);
      return;
    }
    const last = rows[rows.length - 1];
    if (last?.type === "skip") last.count++;
    else rows.push({ type: "skip", count: 1 });
  });
  return rows;
};

export const DiffView: React.FC<{ before: string; after: string }> = ({ before, after }) => {
  const rows = useMemo(() => withoutLongRuns(diffLines(before, after)), [before, after]);

  if (before === after) return <div className="diff-view diff-empty">차이가 없습니다.</div>;
  return (
    <div className="diff-view" tabIndex={0} aria-label="변경 내용">
      {rows.map((row, i) =>
        row.type === "skip" ? (
          <div key={i} className="diff-line diff-skip">같은 줄 {row.count.toLocaleString()}개</div>
        ) : (
          <div key={i} className={`diff-line diff-${row.type}`}>
            <span className="diff-mark">{MARK[row.type]}</span>
            <span className="diff-text">{row.text || " "}</span>
          </div>
        )
      )}
    </div>
  );
};
