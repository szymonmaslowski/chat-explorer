// A fork's Brief, which the runner's and the terminal's set_brief tool write.
export const briefMaxLength = 2_000;

export const setBriefDescription = `Write this fork's Brief: a short paragraph on what the fork handles, its current goal and where it stands, so another session can pick it up without reading the whole conversation. Aim for 600 to 1,000 characters; more than ${briefMaxLength.toLocaleString('en-GB')} is refused. It replaces the previous Brief and needs no approval.`;

export interface ForkBrief {
  text: string;
  updatedAt: number;
  // The fork's newest message when the Brief was written.
  coversMessageId: string | null;
}
