import { DatabaseDocument } from './bulk-docs.dto';

export class AllDocsRequest {
  keys!: string[];
}

export class DocMetaInf {
  id!: string;
  key!: string;
  /** deleted docs are only returned when requested through `keys` */
  value!: { rev: string; deleted?: boolean };
  doc?: DatabaseDocument;
}

export class AllDocsResponse {
  total_rows!: number;
  offset!: number;
  rows!: DocMetaInf[];
}
