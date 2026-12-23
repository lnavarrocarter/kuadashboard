'use strict';
/**
 * lib/mysql/safeError.js
 * MySQL errors whose message is built from the statement itself (names, syntax) or says nothing
 * of the data. Any other message can carry a value, as in EXTRACTVALUE(1, CONCAT('~', email)) or a
 * duplicate key: those are kept with their code only, in answers, stored plans and the audit log.
 */

const SAFE_MESSAGE_CODES = new Set([
  'ER_PARSE_ERROR', 'ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE', 'ER_BAD_TABLE_ERROR', 'ER_BAD_DB_ERROR', 'ER_NO_DB_ERROR',
  'ER_NON_UNIQ_ERROR', 'ER_WRONG_FIELD_WITH_GROUP', 'ER_MIX_OF_GROUP_FUNC_AND_FIELDS', 'ER_SP_DOES_NOT_EXIST',
  'ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', 'ER_OPERAND_COLUMNS', 'ER_SUBQUERY_NO_1_ROW', 'ER_NOT_SUPPORTED_YET',
  'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 'ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR',
  'ER_COLUMNACCESS_DENIED_ERROR', 'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_PROCACCESS_DENIED_ERROR', 'ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT',
  'ER_FUNC_INEXISTENT_NAME_COLLISION', 'ER_ILLEGAL_REFERENCE', 'ER_VIEW_INVALID', 'ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_DEADLOCK',
  'ER_QUERY_TIMEOUT', 'ER_STATEMENT_TIMEOUT',
]);

function safeError(error) {
  if (!error?.mysqlCode || error.kind !== 'failed' || SAFE_MESSAGE_CODES.has(error.mysqlCode)) return error;
  return Object.assign(new Error(`MySQL refused the statement (${error.mysqlCode}); its message is not shown because it can carry row values`), { kind: 'failed', mysqlCode: error.mysqlCode });
}

module.exports = { SAFE_MESSAGE_CODES, safeError };
