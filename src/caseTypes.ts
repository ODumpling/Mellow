export type Column = {
  id: string
  name: string
  type: 'text'|'integer'|'decimal'|'date'|'datetime'|'boolean'|'enum'|'reference'
  min?: string
  max?: string
  step?: string
  exclusiveMin?: boolean
  exclusiveMax?: boolean
  precision?: number
  pattern?: string
  options?: {id:string;label:string}[]
}
export type Cell = { value: string; mode?: 'raw'|'empty'|'null' }
export type CaseRow = { id: string; label: string; cells: Record<string, Cell> }
export type Dataset = { id:string; name:string; revision:number; columns: Column[]; rows: CaseRow[] }
export type Split = {id:string; name:string; paths:{id:string;name:string;stepIds:string[]}[]}
export type CaseTable = {
 dataset: Dataset
 included?: string[]
 bindings: Record<string,{columnId:string;format?:string}>
 splits: Split[]
 assignments: Record<string,Record<string,string>>
}
export type CaseInfo = {id:string;label:string;paths:string[];inputs:Record<string,string>;at:number;timeZone:string;total?:number;relative?:boolean}
