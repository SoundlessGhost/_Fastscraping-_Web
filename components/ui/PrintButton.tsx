"use client";

/// Opens the browser's print dialog, where "Save as PDF" is a destination.
export default function PrintButton({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <button type="button" className={className} onClick={() => window.print()}>
      {children}
    </button>
  );
}
