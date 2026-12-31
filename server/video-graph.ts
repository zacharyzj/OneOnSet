// The output node ID is shared by all local video workflows and saved jobs.
export const videoOutput = '90'
export type Graph = Record<
  string,
  { class_type: string; inputs: Record<string, string | number | boolean | [string, number]> }
>
