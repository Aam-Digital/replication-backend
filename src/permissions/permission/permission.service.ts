import {
  CreateAbility,
  InferSubjects,
  MongoAbility,
  buildMongoQueryMatcher,
  createMongoAbility,
} from '@casl/ability';
import { $and, $nor, $not, $or, and, nor, not, or } from '@ucast/mongo2js';
import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import {
  assertPlainDbName,
  CouchdbService,
} from '../../couchdb/couchdb.service';
import {
  entityDbOf,
  isAttachmentsDb,
} from '../../couchdb/attachment-cleanup.service';
import { isAuditDb } from '../../audit/audit.config';
import { AuditRecordEntity } from '../../audit/audit-record.dto';
import { ArrayItemMapper } from '../../common/json-array-filter';
import { AllDocsResponse } from '../../restricted-endpoints/replication/bulk-document/couchdb-dtos/all-docs.dto';
import { DatabaseDocument } from '../../restricted-endpoints/replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import { UserInfo } from '../../restricted-endpoints/session/user-auth.dto';
import { DocumentRule, RulesService } from '../rules/rules.service';

export const actions = [
  'read',
  'create',
  'update',
  'delete',
  'manage', // Matches any actions
] as const;

export type Action = (typeof actions)[number];
type Subject = InferSubjects<typeof DatabaseDocument> | string;
export type DocumentAbility = MongoAbility<[Action, Subject]>;
export const createDocumentAbility =
  createMongoAbility as CreateAbility<DocumentAbility>;

/**
 * CASL only registers field operators ($eq, $in, $elemMatch, ...) by default.
 * Without the logical operators a rule like `{ $or: [...] }` is parsed as a
 * field literally named "$or" and therefore matches no document at all, so
 * permissions built with them would silently grant nothing.
 */
const conditionsMatcher = buildMongoQueryMatcher(
  { $or, $and, $nor, $not },
  { or, and, nor, not },
);

/**
 * Drop rules whose conditions the matcher cannot compile, e.g. `{ $or: [] }`,
 * which a direct edit of the permission config can introduce. Such a rule
 * throws on every permission check for its subject - and because CASL evaluates
 * rules in order, one broken rule also takes down the valid rules next to it.
 *
 * Validating by compiling with the very matcher that later evaluates the rule
 * keeps the two from drifting apart as the operator set changes.
 *
 * A granting rule is removed, which preserves the deny-by-default outcome such
 * a config already had while the logical operators were unregistered. An
 * inverted rule is kept without its conditions instead, since removing it would
 * lift a restriction.
 */
function withEvaluableConditions(rule: DocumentRule): DocumentRule[] {
  if (!rule.conditions) {
    return [rule];
  }

  try {
    conditionsMatcher(rule.conditions);
    return [rule];
  } catch (error) {
    PermissionService.logger.warn(
      'Ignoring permission rule with unusable conditions',
      {
        subject: rule.subject,
        action: rule.action,
        inverted: !!rule.inverted,
        error: error instanceof Error ? error.message : String(error),
      },
    );

    const { conditions, ...unconditional } = rule;
    return rule.inverted ? [unconditional] : [];
  }
}

function asArray<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : ([value].flat() as T[]);
}

/**
 * The kind of an unusable answer and CouchDB's `error` code, but no other content
 * (e.g. `reason`, ids or keys), as that can hold personal data of records.
 */
function describeUnusableBody(body: unknown): string {
  if (body === null) {
    return 'null';
  }
  if (typeof body === 'string') {
    return `string, ${body.length} characters`;
  }
  const error = (body as { error?: unknown } | undefined)?.error;
  if (typeof error === 'string') {
    return `object, error: ${error}`;
  }
  return Array.isArray(body) ? 'array' : typeof body;
}

/** Whether `action` is permitted on `doc`, see {@link PermissionService.checkerFor}. */
export type PermissionCheck = (
  action: Action,
  doc: DatabaseDocument,
) => boolean;

export function detectDocumentType(subject: DatabaseDocument): string {
  if (!subject._id) {
    throw new Error('Cannot detect document type: missing _id');
  }
  return subject._id.split(':')[0];
}

export function isDesignDocId(id: string | undefined): boolean {
  return !!id?.startsWith('_design/');
}

/** Checks `action` as well, because CASL ignores inverted rules of single actions for `manage`. */
function canWriteDesignDoc(ability: DocumentAbility, action: Action): boolean {
  return ability.can('manage', '_design') && ability.can(action, '_design');
}

/**
 * The decision for writes that do not depend on the rules for the doc itself:
 * design docs, and the audit log, which nobody may change.
 *
 * Clients may add an index to an audit db, but no validation function: it could
 * make CouchDB reject new audit records.
 *
 * @returns `undefined` if the rules for the doc decide
 */
function decideSpecialWrite(
  ability: DocumentAbility,
  db: string,
  action: Action,
  doc: DatabaseDocument,
): boolean | undefined {
  if (action === 'read') {
    return undefined;
  }
  if (isDesignDocId(doc._id)) {
    const blocksAuditRecords = isAuditDb(db) && 'validate_doc_update' in doc;
    return !blocksAuditRecords && canWriteDesignDoc(ability, action);
  }
  if (
    isAuditDb(db) ||
    detectDocumentType(doc) === AuditRecordEntity.ENTITY_TYPE
  ) {
    return false;
  }
  return undefined;
}

/**
 * Service that creates ability objects which can be used to check permissions.
 *
 * For more information about the abilities check the CASL docs {@link https://casl.js.org/v5/en/guide/intro}
 */
@Injectable()
export class PermissionService {
  static readonly logger = new Logger(PermissionService.name);

  /** items of a streamed response checked with one entity lookup, see {@link streamMapper} */
  static readonly ENTITY_LOOKUP_BATCH_SIZE = 100;

  /** safety cap to bound memory for systems with very many distinct users */
  static readonly ABILITY_CACHE_MAX_ENTRIES = 1000;

  private readonly abilityCache = new Map<string, DocumentAbility>();

  constructor(
    private rulesService: RulesService,
    private couchdbService: CouchdbService,
  ) {
    this.rulesService.permissionsChanged$.subscribe(() =>
      this.abilityCache.clear(),
    );
  }

  /**
   * Creates an ability object containing all rules that are defined for the roles of the given user.
   * This ability object can be used to check the permissions of the user on various documents.
   *
   * Abilities are cached per user identity: building one deep-clones all
   * rules (user variable injection) and compiles them with CASL, which is
   * wasteful to repeat on every request.
   *
   * An ability is a pure function of the permission config and the user — so
   * no time-based expiry is needed: nothing can go stale without one of the
   * two changing. A config change clears the whole cache (via
   * RulesService.permissionsChanged$); a changed user maps to a different key.
   *
   * @param user for which the ability object should be created
   * @returns DocumentAbility that allows to check the users permissions on a given document and action
   */
  getAbilityFor(user: UserInfo): DocumentAbility {
    const key = this.abilityCacheKey(user);
    const cached = this.abilityCache.get(key);
    if (cached) {
      return cached;
    }

    const rules = (this.rulesService.getRulesForUser(user) ?? []).flatMap(
      withEvaluableConditions,
    );
    const ability = createDocumentAbility(rules, {
      detectSubjectType: detectDocumentType,
      conditionsMatcher,
    });

    if (this.abilityCache.size >= PermissionService.ABILITY_CACHE_MAX_ENTRIES) {
      // simple wholesale eviction; entries are cheap to rebuild
      this.abilityCache.clear();
    }
    this.abilityCache.set(key, ability);
    return ability;
  }

  /**
   * Cache key covering everything that influences the computed rules.
   * RulesService can inject *any* `${user.*}` field into rule conditions, so
   * the key reflects the whole user object — keying on a fixed subset would
   * let two users that differ only in some other referenced field share a
   * cached ability.
   */
  private abilityCacheKey(user: UserInfo): string {
    if (!user) {
      return 'anonymous';
    }
    return JSON.stringify(user);
  }

  async isAllowedTo(
    action: Action,
    documentToAccess: DatabaseDocument,
    user: UserInfo,
    db: string,
  ): Promise<boolean> {
    const can = await this.checkerFor(user, db, [documentToAccess]);
    return can(action, documentToAccess);
  }

  /**
   * Whether the user may read every doc of `db`, whatever its type and content,
   * so that a response needs no check per doc.
   *
   * Never the case for an attachments db, where a doc without an entity is
   * denied to everyone.
   */
  canReadAll(user: UserInfo, db: string): boolean {
    assertPlainDbName(db);
    if (isAttachmentsDb(db)) {
      return false;
    }
    const readRules = this.getAbilityFor(user).rules.filter((rule) =>
      asArray(rule.action).some((a) => a === 'read' || a === 'manage'),
    );
    return (
      !readRules.some((rule) => rule.inverted) &&
      readRules.some(
        (rule) =>
          !rule.conditions &&
          !rule.fields &&
          asArray(rule.subject).includes('all'),
      )
    );
  }

  /**
   * The permission check for the given docs of `db`, which every endpoint uses.
   *
   * A doc of an attachments db only holds the files of its entity, so the rules are
   * evaluated on that entity (fetched here, in one request for all docs). A doc whose
   * entity does not exist is denied. Any write to it is allowed with either `create`
   * or `update` permission for the entity, as it changes a field of the entity;
   * `read` is more sensitive and checked strictly.
   *
   * In every db, any write to a design doc needs `manage` permission for `_design`.
   * Conditions of the rules are not evaluated for this.
   * The audit log is read-only for everyone, whatever the rules say.
   * Only `POST /<db>/_index` does not use this check: any logged-in user may create an
   * index for `_find`.
   */
  async checkerFor(
    user: UserInfo,
    db: string,
    docs: DatabaseDocument[],
  ): Promise<PermissionCheck> {
    const can = this.syncCheckerFor(user, db);
    if (can) {
      return can;
    }

    const ability = this.getAbilityFor(user);
    const entities = await this.fetchExistingDocs(entityDbOf(db), docs);
    return (action, doc) => {
      const decision = decideSpecialWrite(ability, db, action, doc);
      if (decision !== undefined) {
        return decision;
      }
      const entity = entities.get(doc._id!);
      if (!entity) {
        return false;
      }
      return action === 'read'
        ? ability.can('read', entity)
        : ability.can('create', entity) || ability.can('update', entity);
    };
  }

  /**
   * {@link checkerFor} where it needs no lookups, i.e. for all but attachments dbs.
   */
  private syncCheckerFor(
    user: UserInfo,
    db: string,
  ): PermissionCheck | undefined {
    assertPlainDbName(db);
    if (isAttachmentsDb(db)) {
      return undefined;
    }
    const ability = this.getAbilityFor(user);
    return (action, doc) =>
      decideSpecialWrite(ability, db, action, doc) ?? ability.can(action, doc);
  }

  /**
   * {@link checkerFor} for the items of a streamed response, with `docsOf` an item.
   * Items of a db that needs lookups are mapped in batches, one lookup each.
   */
  streamMapper<T>(
    user: UserInfo,
    db: string,
    docsOf: (item: T) => DatabaseDocument[],
    mapItem: (item: T, can: PermissionCheck) => unknown,
  ): ArrayItemMapper {
    const can = this.syncCheckerFor(user, db);
    if (can) {
      return (item: T) => mapItem(item, can);
    }
    return {
      batchSize: PermissionService.ENTITY_LOOKUP_BATCH_SIZE,
      mapBatch: async (items: T[]) => {
        const can = await this.checkerFor(user, db, items.flatMap(docsOf));
        return items.map((item) => mapItem(item, can));
      },
    };
  }

  /**
   * The existing (not deleted) docs of `db` with the ids of `docs`, by id.
   *
   * @throws BadGatewayException if CouchDB's answer has no list of rows, as it
   *   does not tell which docs exist
   */
  async fetchExistingDocs(
    db: string,
    docs: DatabaseDocument[],
  ): Promise<Map<string, DatabaseDocument>> {
    const keys = [
      ...new Set(docs.map((doc) => doc._id).filter((id): id is string => !!id)),
    ];
    const existingDocs = new Map<string, DatabaseDocument>();
    if (keys.length === 0) {
      return existingDocs;
    }
    const response = await firstValueFrom(
      this.couchdbService.post<AllDocsResponse>(
        db,
        '_all_docs',
        { keys },
        { include_docs: true },
      ),
    );
    if (!Array.isArray(response?.rows)) {
      const error = new BadGatewayException(
        {
          error: 'bad_gateway',
          reason: 'unusable response from the database',
        },
        { cause: new Error(`CouchDB sent ${describeUnusableBody(response)}`) },
      );
      // not part of the response, only used to group the error in Sentry
      error.message = 'Lookup of existing docs returned no list of rows';
      throw error;
    }
    for (const row of response.rows) {
      if (row.doc) {
        existingDocs.set(row.id, row.doc);
      }
    }
    return existingDocs;
  }
}
