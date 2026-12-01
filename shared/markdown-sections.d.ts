export function headingSpans(
  lines: string[],
): { heading: string; level: number; start: number; end: number }[];
export function repeatedHeadingRefusal(
  content: string | null | undefined,
  heading: string,
): string | undefined;
export function applySectionEdit(
  original: string | null | undefined,
  heading: string,
  section: string,
): string;
export function sectionsHeaded(content: string | null | undefined, heading: string): string[];
