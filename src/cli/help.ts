/** Two columns, name and explanation, that keep their shape on a narrow screen. */
import { t } from "../i18n/index.ts"
import { commands } from "./commands.ts"
import { theme } from "./theme.ts"
import { displayWidth, padToWidth, wrapHanging } from "./width.ts"

/** From the command table itself, so that a new command can't be missing here */
export function helpText(columns: number): string {
  return twoColumns([...t.helpKeys, ["", ""], ...commands().map((one): [string, string] => [one.name, one.hint])], columns)
}

/** Five columns are the elbow and the indent that commandLines puts in front */
export function twoColumns(rows: Array<[string, string]>, columns: number): string {
  const name = Math.max(...rows.map(([key]) => displayWidth(key))) + 2
  return rows.map(([key, text]) => {
    const [first = "", ...rest] = wrapHanging(text, Math.max(8, columns - name - 5))
    return ["  " + padToWidth(key, name) + theme.dim(first), ...rest.map((line) => " ".repeat(name + 2) + theme.dim(line))].join("\n").trimEnd()
  }).join("\n")
}
