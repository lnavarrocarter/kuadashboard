<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @mousedown.self="$emit('close')">
      <div class="modal-box db-connect" data-test="db-connect">
        <div class="modal-header">
          <span><i data-lucide="database"></i> {{ isEdit ? t('databases.connect.editTitle') : t('databases.connect.title') }}</span>
          <button class="btn-close" :aria-label="t('databases.connect.close')" @click="$emit('close')">✕</button>
        </div>

        <div class="modal-body db-body">
          <div class="db-row">
            <label class="field-label db-grow">
              <span class="db-label">{{ t('databases.connect.name') }}</span>
              <input v-model="form.name" class="ctrl-input" :placeholder="t('databases.connect.namePlaceholder')" data-test="db-name" />
            </label>
            <label class="field-label db-grow">
              <span class="db-label">{{ t('databases.connect.group') }}</span>
              <input v-model="form.group" class="ctrl-input" list="db-groups" :placeholder="t('databases.connect.groupPlaceholder')" data-test="db-group" />
              <datalist id="db-groups"><option v-for="group in groups" :key="group" :value="group" /></datalist>
            </label>
          </div>

          <div class="field-label">{{ t('databases.connect.serverType') }}</div>
          <div class="db-engines" role="radiogroup" :aria-label="t('databases.connect.serverType')">
            <button v-for="engine in ENGINES" :key="engine.id" type="button" role="radio"
              :class="['db-engine', { active: form.engine === engine.id }]" :aria-checked="form.engine === engine.id"
              :disabled="!engine.ready || (isEdit && familyOf(engine.id) !== familyOf(form.engine))" :title="engine.ready ? engine.label : t('databases.connect.soon', { issue: engine.issue })"
              :data-test="`db-engine-${engine.id}`" @click="chooseEngine(engine.id)">
              <i :data-lucide="engine.icon"></i> {{ engine.label }}
              <small v-if="!engine.ready" class="db-soon">{{ t('databases.connect.soonShort') }}</small>
            </button>
          </div>

          <div class="db-seg db-tabs" role="tablist">
            <button v-for="tab in visibleTabs" :key="tab.id" type="button" role="tab" :aria-selected="activeTab === tab.id"
              :class="['db-seg-btn', { active: activeTab === tab.id }]" :data-test="`db-tab-${tab.id}`" @click="activeTab = tab.id">
              <i :data-lucide="tab.icon"></i> {{ t(tab.labelKey) }}<span v-if="form.transport === tab.id" class="db-on" :title="t('databases.connect.inUse')">●</span>
            </button>
          </div>

          <!-- Main -->
          <!-- SQLite (#549): a file on this computer, opened read-only; no server, user or TLS. -->
          <template v-if="activeTab === 'main' && isSqlite">
            <div class="field-label">
              <span class="db-label">{{ t('databases.sqlite.file') }} <span class="db-required">*</span></span>
              <div class="db-file">
                <input v-model="form.sqlitePath" class="ctrl-input code-input" :placeholder="t('databases.sqlite.filePlaceholder')" autocomplete="off" spellcheck="false" data-test="db-sqlite-path" />
                <button v-if="canBrowse" type="button" class="btn" data-test="db-sqlite-browse" @click="browseFile"><i data-lucide="folder-open"></i> {{ t('databases.sqlite.browse') }}</button>
              </div>
              <small class="text-dim">{{ t(canBrowse ? 'databases.sqlite.fileHint' : 'databases.sqlite.fileHintBrowser') }}</small>
            </div>
            <small v-if="!form.sqliteWrites" class="text-dim" data-test="db-sqlite-readonly">{{ t('databases.sqlite.readOnly') }}</small>
            <!-- Changes to the file (#549): the person's own, reviewed, after a copy of the file. -->
            <label class="db-switch">
              <input type="checkbox" v-model="form.sqliteWrites" data-test="db-sqlite-writes" /> {{ t('databases.sqlite.allowWrites') }}
            </label>
            <small v-if="form.sqliteWrites" class="text-dim" data-test="db-sqlite-writes-hint">{{ t('databases.sqlite.allowWritesHint') }}</small>
          </template>
          <!-- DynamoDB (#550): an AWS profile KUA already has, its region and, optionally, an endpoint. -->
          <template v-else-if="activeTab === 'main' && isDynamo">
            <div class="db-row">
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.dynamo.awsProfile') }} <span class="db-required">*</span></span>
                <select v-model="form.awsProfile" class="ctrl-select" data-test="db-aws-profile">
                  <option value="" disabled>{{ t('databases.dynamo.chooseProfile') }}</option>
                  <option v-for="option in awsProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
                </select>
              </label>
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.dynamo.region') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                <input v-model="form.awsRegion" class="ctrl-input" placeholder="us-east-1" autocomplete="off" data-test="db-aws-region" />
              </label>
            </div>
            <small v-if="!awsProfiles.length" class="text-dim" data-test="db-aws-none">{{ t('databases.dynamo.noProfiles') }}</small>
            <small v-else class="text-dim">{{ t('databases.dynamo.profileHint') }}</small>
            <label class="field-label">
              <span class="db-label">{{ t('databases.dynamo.endpoint') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.dynamoEndpoint" class="ctrl-input code-input" placeholder="http://localhost:8000" autocomplete="off" data-test="db-dynamo-endpoint" />
              <small class="text-dim">{{ t('databases.dynamo.endpointHint') }}</small>
            </label>
            <small class="text-dim" data-test="db-dynamo-cost">{{ t('databases.dynamo.freeCalls') }}</small>
          </template>
          <!-- Firestore (#550): a GCP profile KUA already has, the project and database, or the local emulator. -->
          <template v-else-if="activeTab === 'main' && isFirestore">
            <div class="db-row">
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.firestore.gcpProfile') }} <span v-if="!form.firestoreEmulator.trim()" class="db-required">*</span></span>
                <select v-model="form.gcpProfile" class="ctrl-select" data-test="db-firestore-profile">
                  <option value="">{{ t(form.firestoreEmulator.trim() ? 'databases.firestore.noProfile' : 'databases.dynamo.chooseProfile') }}</option>
                  <option v-for="option in gcpProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
                </select>
              </label>
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.firestore.project') }} <small class="text-dim">{{ t(form.firestoreEmulator.trim() ? 'databases.firestore.required' : 'databases.connect.optional') }}</small></span>
                <input v-model="form.gcpProject" class="ctrl-input" placeholder="my-project" autocomplete="off" data-test="db-firestore-project" />
              </label>
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.firestore.database') }}</span>
                <input v-model="form.firestoreDatabase" class="ctrl-input code-input" placeholder="(default)" autocomplete="off" data-test="db-firestore-database" />
              </label>
            </div>
            <small v-if="!gcpProfiles.length" class="text-dim" data-test="db-gcp-none">{{ t('databases.import.noGcpProfiles') }}</small>
            <small v-else class="text-dim">{{ t('databases.firestore.profileHint') }}</small>
            <label class="field-label">
              <span class="db-label">{{ t('databases.firestore.emulatorHost') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.firestoreEmulator" class="ctrl-input code-input" placeholder="localhost:8080" autocomplete="off" data-test="db-firestore-emulator" />
              <small class="text-dim">{{ t('databases.firestore.emulatorHint') }}</small>
            </label>
            <small class="text-dim" data-test="db-firestore-cost">{{ t('databases.firestore.costHint') }}</small>
          </template>
          <template v-else-if="activeTab === 'main'">
            <label class="db-switch">
              <input type="checkbox" v-model="useString" data-test="db-use-string" @change="onStringToggle" />
              {{ t('databases.connect.useString') }}
            </label>
            <template v-if="useString">
              <label class="field-label">
                <span class="db-label">{{ t('databases.connect.string') }}</span>
                <input v-model="connectionString" class="ctrl-input code-input" placeholder="mysql://kua_ro:password@db.example.lan:3306/shop?ssl-mode=VERIFY_IDENTITY" autocomplete="off" spellcheck="false" data-test="db-string" @input="applyString" />
              </label>
              <small v-if="stringError" class="text-red" data-test="db-string-error">{{ t(`databases.connect.stringError.${stringError}`) }}</small>
              <small v-else class="text-dim">{{ t(isMongo ? 'databases.mongo.stringHint' : 'databases.connect.stringHint') }}</small>
            </template>
            <template v-else>
              <!-- Import from AWS (#551): an RDS instance or an Aurora/DocumentDB cluster fills the fields. -->
              <div v-if="canImport" class="db-import" data-test="db-import">
                <div v-if="!importOpen" class="db-import-buttons">
                  <button class="btn sm" type="button" data-test="db-import-open" @click="openImport('aws')"><i data-lucide="cloud-download"></i> {{ t('databases.import.open') }}</button>
                  <button v-if="form.engine !== 'mariadb' && form.engine !== 'mongo'" class="btn sm" type="button" data-test="db-import-open-gcp" @click="openImport('gcp')"><i data-lucide="cloud-download"></i> {{ t('databases.import.openGcp') }}</button>
                </div>
                <template v-else>
                  <div class="db-row">
                    <label class="field-label db-grow">
                      <span class="db-label">{{ t(importProvider === 'gcp' ? 'databases.import.gcpProfile' : 'databases.dynamo.awsProfile') }}</span>
                      <select v-model="importProfile" class="ctrl-select" data-test="db-import-profile">
                        <option value="" disabled>{{ t('databases.dynamo.chooseProfile') }}</option>
                        <option v-for="option in importProvider === 'gcp' ? gcpProfiles : awsProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
                      </select>
                    </label>
                    <label v-if="importProvider === 'gcp'" class="field-label db-grow">
                      <span class="db-label">{{ t('databases.import.project') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                      <input v-model="importRegion" class="ctrl-input" placeholder="my-project" autocomplete="off" data-test="db-import-project" />
                    </label>
                    <label v-else class="field-label db-grow">
                      <span class="db-label">{{ t('databases.dynamo.region') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                      <input v-model="importRegion" class="ctrl-input" placeholder="us-east-1" autocomplete="off" data-test="db-import-region" />
                    </label>
                    <button class="btn sm db-import-list" type="button" :disabled="!importProfile || importing" data-test="db-import-list" @click="listImport">{{ importing ? t('common.loading') : t('databases.import.list') }}</button>
                  </div>
                  <small v-if="importProvider === 'aws' && !awsProfiles.length" class="text-dim">{{ t('databases.dynamo.noProfiles') }}</small>
                  <small v-if="importProvider === 'gcp' && !gcpProfiles.length" class="text-dim">{{ t('databases.import.noGcpProfiles') }}</small>
                  <p v-if="importError" class="text-red db-import-error" data-test="db-import-error">{{ importError }}</p>
                  <div v-if="importResult" class="db-import-items" data-test="db-import-items">
                    <small v-if="!importResult.items.length" class="text-dim">{{ t(`databases.import.${importProvider === 'gcp' ? 'noneGcp' : 'none'}${isRedis ? 'Caches' : ''}`, { region: importResult.region, project: importResult.project }) }}</small>
                    <button v-for="item in importResult.items" :key="`${item.kind}:${item.id}`" type="button" class="db-import-item" :disabled="!item.engine || !item.host" :data-test="`db-import-item-${item.id}`" @click="applyImport(item)">
                      <strong>{{ item.id }}</strong>
                      <span>{{ item.flavor || item.rdsEngine || item.version }} {{ item.rdsEngine || item.flavor ? item.version || '' : '' }} · {{ t(`databases.import.kind.${item.kind}`) }}{{ item.members ? ` (${item.members})` : '' }}{{ item.region && importProvider === 'gcp' ? ` · ${item.region}` : '' }}</span>
                      <small>{{ item.public ? t('databases.import.public') : t('databases.import.private') }}{{ item.iamAuth ? ' · IAM' : '' }}{{ item.engine === 'redis' ? ` · ${item.tls ? 'TLS' : t('databases.import.noTls')} · ${t(`databases.import.cacheAuth.${item.auth}`)}` : '' }}{{ item.engine ? '' : ` · ${t('databases.import.unsupported')}` }}</small>
                    </button>
                  </div>
                  <small class="text-dim">{{ t(isRedis ? 'databases.import.hintCaches' : importProvider === 'gcp' ? 'databases.import.hintGcp' : 'databases.import.hint') }}</small>
                </template>
                <p v-if="imported" class="db-import-done" data-test="db-import-done">{{ t('databases.import.done', { id: imported.id }) }} <template v-if="!imported.public">{{ t('databases.import.privateHint') }}</template> <template v-if="imported.engine === 'redis' && imported.auth !== 'none'">{{ t(`databases.import.cacheAuthHint.${imported.auth}`) }}</template></p>
                <p v-if="form.cloudResource" class="db-linked text-dim" data-test="db-linked">{{ t('databases.import.linked') }} <button type="button" class="btn-link" data-test="db-unlink" @click="form.cloudResource = ''">{{ t('databases.import.unlink') }}</button></p>
              </div>
              <div v-if="isRedis" class="field-label">
                <span class="db-label">{{ t('databases.redis.mode') }}</span>
                <div class="db-seg" data-test="db-redis-modes">
                  <button v-for="mode in ['standalone', 'sentinel', 'cluster']" :key="mode" type="button" :class="['db-seg-btn', { active: form.redisMode === mode }]" :data-test="`db-redis-mode-${mode}`" @click="form.redisMode = mode">{{ t(`databases.redis.modes.${mode}`) }}</button>
                </div>
                <small class="text-dim">{{ t(`databases.redis.modeHint.${form.redisMode}`) }}</small>
              </div>
              <div v-if="isMongo" class="field-label">
                <span class="db-label">{{ t('databases.redis.mode') }}</span>
                <div class="db-seg" data-test="db-mongo-modes">
                  <button v-for="mode in ['standalone', 'replicaset', 'srv']" :key="mode" type="button" :class="['db-seg-btn', { active: form.mongoMode === mode }]" :data-test="`db-mongo-mode-${mode}`" @click="form.mongoMode = mode">{{ t(`databases.mongo.modes.${mode}`) }}</button>
                </div>
                <small class="text-dim">{{ t(`databases.mongo.modeHint.${form.mongoMode}`) }}</small>
              </div>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t(isSentinel ? 'databases.redis.firstSentinel' : isCluster ? 'databases.redis.firstNode' : isSrv ? 'databases.mongo.srvName' : 'databases.connect.host') }} <span class="db-required">*</span></span>
                  <input v-model="form.host" class="ctrl-input" :placeholder="isSrv ? 'cluster0.abcde.mongodb.net' : '127.0.0.1'" :disabled="Boolean(form.socket)" data-test="db-host" />
                </label>
                <div v-if="!isSrv" class="field-label db-port">
                  <span class="db-label">{{ t('databases.connect.port') }}</span>
                  <div class="db-stepper">
                    <button type="button" class="btn btn-sm" :aria-label="t('databases.connect.portDown')" :disabled="Boolean(form.socket)" @click="stepPort(-1)">−</button>
                    <input v-model="form.port" class="ctrl-input" inputmode="numeric" :placeholder="String(defaultPort)" :disabled="Boolean(form.socket)" data-test="db-port" />
                    <button type="button" class="btn btn-sm" :aria-label="t('databases.connect.portUp')" :disabled="Boolean(form.socket)" @click="stepPort(1)">+</button>
                  </div>
                </div>
              </div>
              <label v-if="isCluster" class="field-label">
                <span class="db-label">{{ t('databases.redis.moreNodes') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                <input v-model="form.redisNodes" class="ctrl-input code-input" placeholder="10.0.0.2:6379, 10.0.0.3:6379" data-test="db-redis-nodes" />
              </label>
              <div v-if="isMongo && form.mongoMode === 'replicaset'" class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.mongo.moreHosts') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.mongoHosts" class="ctrl-input code-input" placeholder="10.0.0.2:27017, 10.0.0.3:27017" data-test="db-mongo-hosts" />
                </label>
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.mongo.replicaSet') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.replicaSet" class="ctrl-input" placeholder="rs0" autocomplete="off" data-test="db-mongo-replica-set" />
                </label>
              </div>
              <template v-if="isSentinel">
                <div class="db-row">
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.redis.master') }} <span class="db-required">*</span></span>
                    <input v-model="form.redisMaster" class="ctrl-input" placeholder="mymaster" autocomplete="off" data-test="db-redis-master" />
                  </label>
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.redis.moreSentinels') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                    <input v-model="form.redisSentinels" class="ctrl-input code-input" placeholder="10.0.0.2:26379, 10.0.0.3:26379" data-test="db-redis-sentinels" />
                  </label>
                </div>
                <div class="db-row">
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.redis.sentinelUser') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                    <input v-model="form.sentinelUser" class="ctrl-input" autocomplete="off" data-test="db-redis-sentinel-user" />
                  </label>
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.redis.sentinelPassword') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                    <input v-model="form.sentinelPassword" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.DB_REDIS_SENTINEL_PASSWORD ? t('databases.connect.keepPassword') : ''" data-test="db-redis-sentinel-password" />
                  </label>
                </div>
              </template>
              <!-- IAM sign-in to RDS and Aurora (#551): a token signed with an AWS profile per session. -->
              <div v-if="supportsIam" class="field-label">
                {{ t('databases.import.auth') }}
                <div class="db-seg" data-test="db-auth-modes">
                  <button v-for="mode in authModes" :key="mode" type="button" :class="['db-seg-btn', { active: form.auth === mode }]" :data-test="`db-auth-${mode}`" @click="setAuth(mode)">{{ t(`databases.import.authMode.${mode}`) }}</button>
                </div>
              </div>
              <template v-if="isGcpIam">
                <label class="field-label">
                  <span class="db-label">{{ t('databases.import.gcpSignWith') }} <span class="db-required">*</span></span>
                  <select v-model="form.gcpProfile" class="ctrl-select" data-test="db-gcp-iam-profile">
                    <option value="" disabled>{{ t('databases.dynamo.chooseProfile') }}</option>
                    <option v-for="option in gcpProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
                  </select>
                </label>
                <small class="text-dim" data-test="db-gcp-iam-hint">{{ t('databases.import.gcpIamHint') }}</small>
              </template>
              <template v-if="isAwsIam">
                <div class="db-row">
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.import.signWith') }} <span class="db-required">*</span></span>
                    <select v-model="form.awsProfile" class="ctrl-select" data-test="db-iam-profile">
                      <option value="" disabled>{{ t('databases.dynamo.chooseProfile') }}</option>
                      <option v-for="option in awsProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
                    </select>
                  </label>
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.dynamo.region') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                    <input v-model="form.awsRegion" class="ctrl-input" placeholder="eu-west-1" autocomplete="off" data-test="db-iam-region" />
                  </label>
                </div>
                <!-- ElastiCache and MemoryDB (#551): the token names the cache, not its host. -->
                <div v-if="isRedis" class="db-row">
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.redis.cacheName') }} <span class="db-required">*</span></span>
                    <input v-model="form.cacheName" class="ctrl-input" placeholder="orders-cache" autocomplete="off" data-test="db-cache-name" />
                  </label>
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.redis.cacheKind') }}</span>
                    <select v-model="form.cacheKind" class="ctrl-select" data-test="db-cache-kind">
                      <option v-for="kind in ['elasticache', 'serverless', 'memorydb']" :key="kind" :value="kind">{{ t(`databases.import.kind.${kind}`) }}</option>
                    </select>
                  </label>
                </div>
                <small class="text-dim" data-test="db-iam-hint">{{ t(isRedis ? 'databases.import.iamHintRedis' : form.engine === 'postgres' ? 'databases.import.iamHintPostgres' : 'databases.import.iamHintMysql') }}</small>
              </template>
              <template v-if="isMssql">
                <div class="field-label">
                  {{ t('databases.import.auth') }}
                  <div class="db-seg" data-test="db-mssql-auths">
                    <button v-for="mode in MSSQL_AUTHS" :key="mode" type="button" :class="['db-seg-btn', { active: form.mssqlAuth === mode }]" :data-test="`db-mssql-auth-${mode}`" @click="form.mssqlAuth = mode">{{ t(`databases.mssql.auth.${mode}`) }}</button>
                  </div>
                  <small class="text-dim">{{ t(`databases.mssql.authHint.${form.mssqlAuth}`) }}</small>
                </div>
                <div class="db-row">
                  <label class="field-label db-grow">
                    <span class="db-label">{{ t('databases.mssql.instance') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                    <input v-model="form.mssqlInstance" class="ctrl-input" placeholder="SQLEXPRESS" autocomplete="off" data-test="db-mssql-instance" />
                  </label>
                  <label v-if="form.mssqlAuth === 'ntlm'" class="field-label db-grow">
                    <span class="db-label">{{ t('databases.mssql.domain') }} <span class="db-required">*</span></span>
                    <input v-model="form.mssqlDomain" class="ctrl-input" placeholder="CORP" autocomplete="off" data-test="db-mssql-domain" />
                  </label>
                  <label v-if="form.mssqlAuth.startsWith('entra')" class="field-label db-grow">
                    <span class="db-label">{{ t('databases.mssql.tenant') }} <span v-if="form.mssqlAuth === 'entra-service-principal'" class="db-required">*</span><small v-else class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                    <input v-model="form.mssqlTenant" class="ctrl-input" placeholder="contoso.onmicrosoft.com" autocomplete="off" data-test="db-mssql-tenant" />
                  </label>
                </div>
                <small v-if="form.mssqlInstance && !form.port" class="text-dim" data-test="db-mssql-instance-hint">{{ t('databases.mssql.instanceHint') }}</small>
              </template>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t(isMssql && form.mssqlAuth === 'entra-service-principal' ? 'databases.mssql.clientId' : 'databases.connect.user') }} <span v-if="(!isRedis && !isMongo) || isAwsIam" class="db-required">*</span><small v-else class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.user" class="ctrl-input" placeholder="kua_ro" autocomplete="off" data-test="db-user" />
                </label>
                <label v-if="!isIam" class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.password') }}</span>
                  <input v-model="form.password" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.MYSQL_PASSWORD ? t('databases.connect.keepPassword') : ''" data-test="db-password" />
                </label>
              </div>
              <label v-if="isMongo" class="field-label">
                <span class="db-label">{{ t('databases.mongo.authSource') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                <input v-model="form.authSource" class="ctrl-input" placeholder="admin" autocomplete="off" data-test="db-mongo-auth-source" />
              </label>
              <label v-if="isMssql" class="field-label">
                <span class="db-label">{{ t('databases.connect.database') }} <small class="text-dim">{{ t('databases.mssql.databaseHint') }}</small></span>
                <input v-model="form.database" class="ctrl-input" placeholder="shop" data-test="db-database" />
              </label>
              <div v-if="!isCluster && !isMongo && !isMssql" class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.database') }} <small class="text-dim">{{ isRedis ? t('databases.redis.dbHint') : t('databases.connect.optional') }}</small></span>
                  <input v-model="form.database" class="ctrl-input" :placeholder="isRedis ? '0' : 'shop'" :inputmode="isRedis ? 'numeric' : undefined" data-test="db-database" />
                </label>
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.socket') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.socket" class="ctrl-input code-input" :placeholder="form.engine === 'postgres' ? '/var/run/postgresql' : isRedis ? '/var/run/redis/redis.sock' : '/var/run/mysqld/mysqld.sock'" data-test="db-socket" />
                </label>
              </div>
              <small class="text-dim">{{ t(form.engine === 'postgres' ? 'databases.postgres.userHint' : isMssql ? 'databases.mssql.userHint' : isRedis ? 'databases.redis.userHint' : isMongo ? 'databases.mongo.userHint' : 'databases.connect.userHint') }}</small>
            </template>
            <small v-if="viaProxy" class="text-dim" data-test="db-tls-proxy">{{ t('databases.cloudsqlProxy.tlsHint') }}</small>
            <div v-if="!viaProxy" class="field-label">
              TLS
              <div class="db-seg" data-test="db-tls-modes">
                <button v-for="mode in TLS_MODES" :key="mode" type="button" :class="['db-seg-btn', { active: form.tls === mode }]" :disabled="Boolean(form.socket) || (isIam && mode === 'off')" :data-test="`db-tls-${mode}`" @click="form.tls = mode">{{ t(`mysql.tls.${mode}`) }}</button>
              </div>
              <small class="text-dim">{{ form.socket ? t('databases.connect.socketPlain') : isMongo && form.tls === 'off' ? t('databases.mongo.tlsOffHint') : t(`mysql.tls.${form.tls}Hint`) }}</small>
            </div>
            <label v-if="form.tls !== 'off' && !form.socket && !viaProxy" class="field-label">
              {{ t('databases.connect.ca') }} <small v-if="form.tls === 'verify'" class="text-dim">{{ t('databases.connect.optional') }}</small>
              <textarea v-model="form.ca" class="ctrl-input code-input" rows="3" placeholder="-----BEGIN CERTIFICATE-----" data-test="db-ca" />
              <small v-if="isAwsHost && !form.ca.trim()" class="text-dim" data-test="db-rds-ca-hint">{{ t('databases.import.caHint') }}</small>
            </label>
          </template>

          <!-- SSH tunnel and proxies (#545): one of them, or a direct connection -->
          <template v-else-if="TRANSPORT_TABS.has(activeTab)">
            <label class="db-switch">
              <input type="checkbox" :checked="form.transport === activeTab" :data-test="`db-use-${activeTab}`" @change="form.transport = $event.target.checked ? activeTab : 'direct'" />
              {{ t(`databases.connect.use.${activeTab}`) }}
            </label>
            <small class="text-dim">{{ t(`databases.connect.transportHint.${activeTab}`) }}</small>
            <template v-if="activeTab === 'ssh'">
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.sshHost') }} <span class="db-required">*</span></span>
                  <input v-model="form.sshHost" class="ctrl-input" placeholder="bastion.example.lan" :disabled="form.transport !== 'ssh'" data-test="db-ssh-host" />
                </label>
                <label class="field-label db-port">
                  <span class="db-label">{{ t('databases.connect.port') }}</span>
                  <input v-model="form.sshPort" class="ctrl-input" inputmode="numeric" placeholder="22" :disabled="form.transport !== 'ssh'" data-test="db-ssh-port" />
                </label>
              </div>
              <label class="field-label">
                <span class="db-label">{{ t('databases.connect.user') }} <span class="db-required">*</span></span>
                <input v-model="form.sshUser" class="ctrl-input" autocomplete="off" placeholder="deploy" :disabled="form.transport !== 'ssh'" data-test="db-ssh-user" />
              </label>
              <div class="db-seg" data-test="db-ssh-auth">
                <button v-for="mode in ['password', 'key']" :key="mode" type="button" :class="['db-seg-btn', { active: form.sshAuth === mode }]" :disabled="form.transport !== 'ssh'" :data-test="`db-ssh-auth-${mode}`" @click="form.sshAuth = mode">{{ t(`databases.connect.sshAuth.${mode}`) }}</button>
              </div>
              <label v-if="form.sshAuth === 'password'" class="field-label">
                <span class="db-label">{{ t('databases.connect.password') }}</span>
                <input v-model="form.sshPassword" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.DB_SSH_PASSWORD ? t('databases.connect.keepPassword') : ''" :disabled="form.transport !== 'ssh'" data-test="db-ssh-password" />
              </label>
              <template v-else>
                <label class="field-label">
                  <span class="db-label">{{ t('databases.connect.privateKey') }}</span>
                  <textarea v-model="form.sshPrivateKey" class="ctrl-input code-input" rows="4" :placeholder="stored.DB_SSH_PRIVATE_KEY ? t('databases.connect.keepKey') : '-----BEGIN OPENSSH PRIVATE KEY-----'" :disabled="form.transport !== 'ssh'" spellcheck="false" data-test="db-ssh-key" />
                </label>
                <label class="field-label">
                  <span class="db-label">{{ t('databases.connect.passphrase') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.sshPassphrase" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.DB_SSH_PASSPHRASE ? t('databases.connect.keepPassword') : ''" :disabled="form.transport !== 'ssh'" data-test="db-ssh-passphrase" />
                </label>
              </template>
              <div class="field-label">
                <span class="db-label">{{ t('databases.connect.hostKey') }}</span>
                <div class="db-hostkey" data-test="db-ssh-hostkey">
                  <code>{{ form.sshHostKey || t('databases.connect.hostKeyNone') }}</code>
                  <button v-if="form.sshHostKey" type="button" class="btn btn-sm" data-test="db-ssh-hostkey-forget" @click="form.sshHostKey = ''">{{ t('databases.connect.hostKeyForget') }}</button>
                </div>
                <small class="text-dim">{{ t('databases.connect.hostKeyHint') }}</small>
              </div>
            </template>
            <!-- AWS Systems Manager (#551): port forwarding through an instance with the SSM agent. -->
            <template v-else-if="activeTab === 'ssm'">
              <label class="field-label">
                <span class="db-label">{{ t('databases.ssm.target') }} <span class="db-required">*</span></span>
                <input v-model="form.ssmTarget" class="ctrl-input code-input" placeholder="i-0123456789abcdef0" autocomplete="off" :disabled="form.transport !== 'ssm'" data-test="db-ssm-target" />
                <small class="text-dim">{{ t('databases.ssm.targetHint') }}</small>
              </label>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.dynamo.awsProfile') }} <span class="db-required">*</span></span>
                  <select v-model="form.awsProfile" class="ctrl-select" :disabled="form.transport !== 'ssm'" data-test="db-ssm-profile">
                    <option value="" disabled>{{ t('databases.dynamo.chooseProfile') }}</option>
                    <option v-for="option in awsProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
                  </select>
                </label>
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.dynamo.region') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.awsRegion" class="ctrl-input" placeholder="eu-west-1" autocomplete="off" :disabled="form.transport !== 'ssm'" data-test="db-ssm-region" />
                </label>
              </div>
              <small class="text-dim" data-test="db-ssm-hint">{{ t('databases.ssm.hint') }}</small>
            </template>
            <!-- Google's Cloud SQL Auth Proxy (#551), by the instance's connection name. -->
            <template v-else-if="activeTab === 'cloudsql-proxy'">
              <label class="field-label">
                <span class="db-label">{{ t('databases.cloudsqlProxy.instance') }} <span class="db-required">*</span></span>
                <input v-model="form.cloudsqlInstance" class="ctrl-input code-input" placeholder="my-project:europe-west1:shop" autocomplete="off" :disabled="form.transport !== 'cloudsql-proxy'" data-test="db-cloudsql-instance" />
              </label>
              <label class="field-label">
                <span class="db-label">{{ t('databases.import.gcpProfile') }} <span class="db-required">*</span></span>
                <select v-model="form.gcpProfile" class="ctrl-select" :disabled="form.transport !== 'cloudsql-proxy'" data-test="db-cloudsql-profile">
                  <option value="" disabled>{{ t('databases.dynamo.chooseProfile') }}</option>
                  <option v-for="option in gcpProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
                </select>
              </label>
              <label class="db-switch">
                <input v-model="form.cloudsqlPrivateIp" type="checkbox" :disabled="form.transport !== 'cloudsql-proxy'" data-test="db-cloudsql-private-ip" />
                {{ t('databases.cloudsqlProxy.privateIp') }}
              </label>
              <small class="text-dim" data-test="db-cloudsql-hint">{{ t('databases.cloudsqlProxy.hint') }}</small>
            </template>
            <template v-else>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.proxyHost') }} <span class="db-required">*</span></span>
                  <input v-model="form.proxyHost" class="ctrl-input" placeholder="proxy.example.lan" :disabled="form.transport !== activeTab" data-test="db-proxy-host" />
                </label>
                <label class="field-label db-port">
                  <span class="db-label">{{ t('databases.connect.port') }}</span>
                  <input v-model="form.proxyPort" class="ctrl-input" inputmode="numeric" :placeholder="activeTab === 'socks' ? '1080' : '3128'" :disabled="form.transport !== activeTab" data-test="db-proxy-port" />
                </label>
              </div>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.user') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.proxyUser" class="ctrl-input" autocomplete="off" :disabled="form.transport !== activeTab" data-test="db-proxy-user" />
                </label>
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.password') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.proxyPassword" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.DB_PROXY_PASSWORD ? t('databases.connect.keepPassword') : ''" :disabled="form.transport !== activeTab" data-test="db-proxy-password" />
                </label>
              </div>
            </template>
          </template>

          <!-- Agents -->
          <template v-else-if="activeTab === 'agents'">
            <div class="db-row">
              <label class="field-label db-grow">
                <span class="db-label">{{ t('mysql.form.environment') }}</span>
                <select v-model="form.environment" class="ctrl-select" data-test="db-environment">
                  <option value="development">{{ t('mysql.form.env.development') }}</option>
                  <option value="staging">{{ t('mysql.form.env.staging') }}</option>
                  <option value="production">{{ t('mysql.form.env.production') }}</option>
                </select>
              </label>
              <label class="field-label db-grow">
                <span class="db-label">{{ t('mysql.policy.title') }}</span>
                <select v-model="form.level" class="ctrl-select" data-test="db-level">
                  <option v-for="level in ['0', '1', '2', '3']" :key="level" :value="level" :disabled="(levelLocked(level) && savedLevel !== level) || (maxLevel !== '' && level > maxLevel)">{{ level }} · {{ t(`mysql.policy.level.${level}`) }}{{ maxLevel !== '' && level > maxLevel ? ` · ${t('databases.connect.soonShort')}` : levelLocked(level) ? ' · Pro' : '' }}</option>
                </select>
                <small v-if="levelLocked(form.level)" class="text-dim" data-test="db-level-plan">{{ t('databases.plan.limited', { level: form.level }) }}</small>
              </label>
            </div>
            <small class="text-dim">{{ t('databases.connect.levelHint') }}</small>
            <small v-if="isMongo" class="text-dim" data-test="db-mongo-levels">{{ t('databases.mongo.levelsHint') }}</small>
            <small v-if="isSqlite" class="text-dim" data-test="db-sqlite-levels">{{ t('databases.sqlite.levelsHint') }}</small>
            <small v-if="isDynamo" class="text-dim" data-test="db-dynamo-levels">{{ t('databases.dynamo.levelsHint') }}</small>
            <small v-if="isFirestore" class="text-dim" data-test="db-firestore-levels">{{ t('databases.firestore.levelsHint') }}</small>
            <!-- Schemas and DDL are for SQL engines. Redis (#547) masks key and field names and takes a write user for level 3. -->
            <label v-if="!isRedis && !isSqlite && !isDynamo && !isFirestore" class="field-label">
              <span class="db-label">{{ t(isMongo ? 'databases.mongo.agentDatabases' : 'mysql.form.agentSchemas') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.agentSchemas" class="ctrl-input" placeholder="shop, crm" data-test="db-agent-schemas" />
              <small class="text-dim">{{ t(isMongo ? 'databases.mongo.agentDatabasesHint' : 'mysql.form.agentSchemasHint') }}</small>
            </label>
            <!-- MongoDB level 2 (#548): field names to mask besides the built-in ones. -->
            <label v-if="isMongo" class="field-label">
              <span class="db-label">{{ t('databases.mongo.maskFields') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.maskColumns" class="ctrl-input" placeholder="nickname, iban" data-test="db-mask-columns" />
              <small class="text-dim">{{ t('databases.mongo.maskFieldsHint') }}</small>
            </label>
            <!-- SQLite level 2 (#549): column names to mask besides the built-in ones. -->
            <label v-if="isSqlite || isDynamo || isFirestore" class="field-label">
              <span class="db-label">{{ t('mysql.form.maskColumns') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.maskColumns" class="ctrl-input" placeholder="salary, diagnosis" data-test="db-mask-columns" />
              <small class="text-dim">{{ t('mysql.form.maskColumnsHint') }}</small>
            </label>
            <!-- DynamoDB level 3 (#550): approved item changes run with this AWS profile. -->
            <label v-if="isDynamo" class="field-label">
              <span class="db-label">{{ t('databases.dynamo.writeProfile') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <select v-model="form.dynamoWriteProfile" class="ctrl-select" data-test="db-dynamo-write-profile">
                <option value="">{{ t('databases.dynamo.noWriteProfile') }}</option>
                <option v-for="option in awsProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
              </select>
              <small class="text-dim">{{ t('databases.dynamo.writeProfileHint') }}</small>
            </label>
            <!-- Firestore level 3 (#550): approved document changes run with this GCP profile. -->
            <label v-if="isFirestore" class="field-label">
              <span class="db-label">{{ t('databases.firestore.writeProfile') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <select v-model="form.firestoreWriteProfile" class="ctrl-select" data-test="db-firestore-write-profile">
                <option value="">{{ t('databases.dynamo.noWriteProfile') }}</option>
                <option v-if="form.firestoreEmulator.trim()" value="emulator">{{ t('databases.firestore.writeEmulator') }}</option>
                <option v-for="option in gcpProfiles" :key="option.id" :value="option.id">{{ option.label }}</option>
              </select>
              <small class="text-dim">{{ t('databases.firestore.writeProfileHint') }}</small>
            </label>
            <!-- MongoDB (#548) takes a write user for level 3, like Redis; its mask field is above. -->
            <template v-if="!isSqlite && !isDynamo && !isFirestore">
            <label v-if="!isMongo" class="field-label">
              <span class="db-label">{{ t(isRedis ? 'databases.redis.maskNames' : 'mysql.form.maskColumns') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.maskColumns" class="ctrl-input" :placeholder="isRedis ? 'nickname, iban' : 'salary, diagnosis'" data-test="db-mask-columns" />
              <small class="text-dim">{{ t(isRedis ? 'databases.redis.maskNamesHint' : 'mysql.form.maskColumnsHint') }}</small>
            </label>
            <div class="field-label">{{ t('mysql.form.writer') }}</div>
            <small class="text-dim">{{ t(isRedis ? 'databases.redis.writerHint' : isMongo ? 'databases.mongo.writerHint' : 'mysql.form.writerHint') }}</small>
            <div class="db-row">
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.connect.writeUser') }}</span>
                <input v-model="form.writeUser" class="ctrl-input" autocomplete="off" placeholder="kua_rw" data-test="db-write-user" />
              </label>
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.connect.writePassword') }}</span>
                <input v-model="form.writePassword" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.MYSQL_WRITE_PASSWORD ? t('databases.connect.keepPassword') : ''" data-test="db-write-password" />
              </label>
            </div>
            <!-- PostgreSQL connections take no DDL from agents (#546). -->
            <label v-if="form.engine !== 'postgres' && !isMssql && !isRedis && !isMongo" class="db-switch">
              <input type="checkbox" v-model="form.allowDdl" data-test="db-allow-ddl" /> {{ t('mysql.form.allowDdl') }}
            </label>
            </template>
          </template>

          <!-- Test result -->
          <div v-if="testing" class="db-result text-dim" data-test="db-testing"><i data-lucide="loader"></i> {{ t('databases.connect.testing') }}</div>
          <div v-else-if="result" :class="['db-result', result.ok ? 'ok' : 'bad']" data-test="db-result">
            <template v-if="result.ok">
              <strong>{{ t('databases.connect.ok', { version: result.version, ms: result.latencyMs }) }}</strong>
              <span>{{ result.performanceSchema === false ? t('databases.connect.psOff') : result.performanceSchema ? t('databases.connect.psOn') : '' }}</span>
              <span v-if="result.writer" :class="result.writer.ok ? '' : 'text-red'">{{ result.writer.ok ? t('databases.connect.writerOk') : t('databases.connect.writerBad', { error: result.writer.error }) }}</span>
              <details v-if="result.grants?.length">
                <summary>{{ t(isSqlite ? 'databases.sqlite.access' : isDynamo || isFirestore ? 'databases.dynamo.access' : 'databases.connect.grants', { n: result.grants.length }) }}</summary>
                <pre class="db-grants">{{ result.grants.join('\n') }}</pre>
              </details>
            </template>
            <template v-else>
              <strong>{{ t(`databases.connect.failed.${FAILURE_KINDS.has(result.code) ? result.code : 'failed'}`) }}<template v-if="result.hop && result.hop !== 'database'"> · {{ t(`databases.connect.hop.${result.hop}`) }}</template></strong>
              <span>{{ result.error }}</span>
              <div v-if="result.fingerprint" class="db-hostkey" data-test="db-hostkey-offer">
                <code>{{ result.fingerprint }}</code>
                <button type="button" class="btn btn-sm primary" data-test="db-hostkey-trust" @click="trustHostKey(result.fingerprint)">{{ t('databases.connect.hostKeyTrust') }}</button>
              </div>
            </template>
          </div>
          <div v-if="saveError" class="db-result bad" data-test="db-save-error">{{ saveError }}</div>
        </div>

        <div class="modal-footer">
          <button class="btn" :disabled="busy || !canTest" data-test="db-test" @click="test()"><i data-lucide="plug-zap"></i> {{ t('databases.connect.test') }}</button>
          <span class="db-spacer"></span>
          <button class="btn" :disabled="busy || !canSave" data-test="db-save" @click="save(false)"><i data-lucide="save"></i> {{ t('databases.connect.save') }}</button>
          <button class="btn primary" :disabled="busy || !canSave" data-test="db-connect-button" @click="save(true)"><i data-lucide="plug"></i> {{ t('databases.connect.connect') }}</button>
          <button class="btn" data-test="db-close" @click="$emit('close')"><i data-lucide="x"></i> {{ t('databases.connect.close') }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
// The connect dialog of the Databases tab (#544, epic #552): name, group, server type and the
// connection by fields or URL, tested before it is saved. MySQL and MariaDB today; the other
// engines of the epic appear as coming soon. MongoDB (#548), SQLite files (#549) and DynamoDB (#550) at level 1. SQL Server (#627). Raising what agents may do still needs the desktop
// app (#539): the server answers DESKTOP_REQUIRED and the dialog shows it.
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import { buildConnectionString, parseConnectionString } from '../../utils/connectionString'
import { usePlan } from '../../composables/usePlan'

const props = defineProps({
  show: { type: Boolean, default: false },
  // The id of the connection to edit; empty to create one.
  profileId: { type: String, default: '' },
})
const emit = defineEmits(['close', 'saved', 'connect'])

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()

const ENGINES = [
  { id: 'mysql', label: 'MySQL', icon: 'database', ready: true, port: 3306 },
  { id: 'mariadb', label: 'MariaDB', icon: 'database', ready: true, port: 3306 },
  { id: 'postgres', label: 'PostgreSQL', icon: 'database', ready: true, port: 5432 },
  // SQL Server, Azure SQL and RDS for SQL Server (#627).
  { id: 'mssql', label: 'SQL Server', icon: 'server', ready: true, port: 1433 },
  { id: 'redis', label: 'Redis / Valkey', icon: 'layers', ready: true, port: 6379 },
  { id: 'mongo', label: 'MongoDB', icon: 'leaf', ready: true, port: 27017 },
  { id: 'sqlite', label: 'SQLite', icon: 'file', ready: true },
  { id: 'dynamodb', label: 'DynamoDB', icon: 'table', ready: true },
  { id: 'firestore', label: 'Firestore', icon: 'flame', ready: true },
]
const MYSQL_FAMILY = new Set(['mysql', 'mariadb'])
// Plans (#558): Free keeps agents at level 1; 2 and 3 show as Pro. A level already saved stays selectable.
const { plan } = usePlan()
const levelLocked = level => level > '1' && plan.value?.features?.agents === false
const savedLevel = ref('')
const READY_ENGINES = new Set(ENGINES.filter(engine => engine.ready).map(engine => engine.id))
// An edited connection keeps its family: MySQL and MariaDB share settings, PostgreSQL has its own.
const familyOf = id => (MYSQL_FAMILY.has(id) ? 'mysql' : id)
const TABS = [
  { id: 'main', icon: 'settings', labelKey: 'databases.connect.tab.main' },
  { id: 'ssh', icon: 'terminal', labelKey: 'databases.connect.tab.ssh' },
  { id: 'socks', icon: 'shuffle', labelKey: 'databases.connect.tab.socks' },
  { id: 'http', icon: 'globe', labelKey: 'databases.connect.tab.http' },
  { id: 'ssm', icon: 'cloud', labelKey: 'databases.connect.tab.ssm' },
  { id: 'cloudsql-proxy', icon: 'shield', labelKey: 'databases.connect.tab.cloudsql-proxy' },
  { id: 'agents', icon: 'bot', labelKey: 'databases.connect.tab.agents' },
]
const TRANSPORT_TABS = new Set(['ssh', 'socks', 'http', 'ssm', 'cloudsql-proxy'])
const TLS_MODES = ['verify', 'verify-ca', 'off']
const FAILURE_KINDS = new Set(['invalid_credentials', 'unreachable', 'timeout', 'tls', 'invalid_profile', 'forbidden', 'ssh_auth', 'ssh_failed', 'proxy_auth', 'proxy_failed', 'host_key_unknown', 'host_key_changed'])

const blank = () => ({
  name: '', group: '', engine: 'mysql', host: '', port: '', user: '', password: '', database: '', socket: '', tls: 'verify', ca: '',
  environment: 'development', level: '0', agentSchemas: '', maskColumns: '', writeUser: '', writePassword: '', allowDdl: false,
  transport: 'direct', sshHost: '', sshPort: '', sshUser: '', sshAuth: 'password', sshPassword: '', sshPrivateKey: '', sshPassphrase: '', sshHostKey: '',
  proxyHost: '', proxyPort: '', proxyUser: '', proxyPassword: '',
  // Redis behind Sentinel (#547): the host and port are the first sentinel's.
  redisMode: 'standalone', redisMaster: '', redisSentinels: '', sentinelUser: '', sentinelPassword: '', redisNodes: '', cacheName: '', cacheKind: 'elasticache',
  // MongoDB (#548): one server, a replica set with more hosts, or a mongodb+srv name.
  mongoMode: 'standalone', mongoHosts: '', replicaSet: '', authSource: '',
  // SQL Server (#627): how the user signs in, and a named instance.
  mssqlAuth: 'sql', mssqlInstance: '', mssqlDomain: '', mssqlTenant: '',
  // SQLite (#549): the file's absolute path on this computer, and whether the person may change it.
  sqlitePath: '', sqliteWrites: false,
  // DynamoDB (#550): an AWS profile id (or local:<name>), a region and an optional endpoint.
  awsProfile: '', awsRegion: '', dynamoEndpoint: '', dynamoWriteProfile: '',
  // Firestore (#550): with gcpProfile, an optional project and database, or the local emulator.
  gcpProject: '', firestoreDatabase: '', firestoreEmulator: '', firestoreWriteProfile: '',
  // IAM sign-in to RDS and Aurora (#551): password or aws-iam, signed with awsProfile.
  auth: 'password',
  ssmTarget: '',
  // Cloud SQL IAM (#551): the GCP profile whose account signs in.
  gcpProfile: '',
  // Cloud SQL Auth Proxy (#551).
  cloudsqlInstance: '', cloudsqlPrivateIp: false,
  // The cloud resources it was imported from: they link the connection to KUApps (#551).
  cloudResource: '',
})
const form = reactive(blank())
const NO_SECRETS = () => ({ MYSQL_PASSWORD: false, MYSQL_WRITE_PASSWORD: false, DB_SSH_PASSWORD: false, DB_SSH_PRIVATE_KEY: false, DB_SSH_PASSPHRASE: false, DB_PROXY_PASSWORD: false, DB_REDIS_SENTINEL_PASSWORD: false })
const stored = reactive(NO_SECRETS())
let original = {}
const activeTab = ref('main')
const useString = ref(false)
const connectionString = ref('')
const stringError = ref('')
const testing = ref(false)
const saving = ref(false)
const result = ref(null)
const saveError = ref('')

const isEdit = computed(() => Boolean(props.profileId))
const busy = computed(() => testing.value || saving.value)
const defaultPort = computed(() => (form.engine === 'redis' && form.redisMode === 'sentinel' ? 26379 : ENGINES.find(engine => engine.id === form.engine)?.port || 3306))
const groups = computed(() => [...new Set(envStore.profiles.map(profile => profile.category).filter(Boolean))].sort())
const isRedis = computed(() => form.engine === 'redis')
const isSentinel = computed(() => isRedis.value && form.redisMode === 'sentinel')
const isCluster = computed(() => isRedis.value && form.redisMode === 'cluster')
const isMongo = computed(() => form.engine === 'mongo')
const isSrv = computed(() => isMongo.value && form.mongoMode === 'srv')
const isSqlite = computed(() => form.engine === 'sqlite')
// MongoDB (#548) and SQLite (#549) connections take agents to level 1 for now: reading values and changes come later.
const isDynamo = computed(() => form.engine === 'dynamodb')
// SQLite rows (#549) and DynamoDB items (#550) at level 2 for now; MongoDB (#548) takes level 3.
// Firestore (#550): levels 1 to 3, approved writes with the write profile.
const isFirestore = computed(() => form.engine === 'firestore')
const isMssql = computed(() => form.engine === 'mssql')
const MSSQL_AUTHS = ['sql', 'ntlm', 'entra-password', 'entra-service-principal']
const maxLevel = computed(() => '')
// A SQLite file and the DynamoDB API take no tunnel: their dialog has the main and agents tabs only.
const noTransport = computed(() => isSqlite.value || isDynamo.value || isFirestore.value)
const visibleTabs = computed(() => (noTransport.value ? TABS.filter(tab => !TRANSPORT_TABS.has(tab.id)) : TABS))
// The AWS profiles KUA has: stored ones, and those of ~/.aws when the AWS plugin can list them.
const localAwsProfiles = ref([])
const awsProfiles = computed(() => [
  ...envStore.profiles.filter(profile => profile.provider === 'aws').map(profile => ({ id: profile.id, label: profile.name })),
  ...localAwsProfiles.value.map(profile => ({ id: `local:${profile.name}`, label: `${profile.name} (~/.aws)` })),
  // A profile saved before and no longer listed stays selectable, so editing keeps it.
  ...(form.awsProfile && !envStore.profiles.some(profile => profile.id === form.awsProfile) && !localAwsProfiles.value.some(profile => `local:${profile.name}` === form.awsProfile) ? [{ id: form.awsProfile, label: form.awsProfile }] : []),
])
// IAM sign-in and Import from AWS (#551).
// Redis and Valkey: AWS IAM on ElastiCache and MemoryDB, which have no Sentinel.
const supportsIam = computed(() => ['mysql', 'mariadb', 'postgres'].includes(form.engine) || (form.engine === 'redis' && form.redisMode !== 'sentinel'))
const isAwsIam = computed(() => supportsIam.value && form.auth === 'aws-iam')
const isGcpIam = computed(() => supportsIam.value && !['mariadb', 'redis'].includes(form.engine) && form.auth === 'gcp-iam')
const isIam = computed(() => isAwsIam.value || isGcpIam.value)
const importProvider = ref('aws')
const viaProxy = computed(() => form.transport === 'cloudsql-proxy')
// Cloud SQL has no MariaDB: GCP IAM is for MySQL and PostgreSQL.
const authModes = computed(() => (['mariadb', 'redis'].includes(form.engine) ? ['password', 'aws-iam'] : ['password', 'aws-iam', 'gcp-iam']))
// GCP profiles KUA has: stored ones and local gcloud configurations.
const localGcpConfigs = ref([])
const gcpProfiles = computed(() => [
  ...envStore.profiles.filter(profile => profile.provider === 'gcp').map(profile => ({ id: profile.id, label: profile.name })),
  ...localGcpConfigs.value.map(config => ({ id: `local:${config.name}`, label: `${config.name} (gcloud)` })),
  ...(form.gcpProfile && !envStore.profiles.some(profile => profile.id === form.gcpProfile) && !localGcpConfigs.value.some(config => `local:${config.name}` === form.gcpProfile) ? [{ id: form.gcpProfile, label: form.gcpProfile }] : []),
])
async function loadGcpConfigs() {
  try { localGcpConfigs.value = await apiFetch('/api/cloud/gcp/gcloud-configs') || [] } catch { localGcpConfigs.value = [] }
}
const canImport = computed(() => ['mysql', 'mariadb', 'postgres', 'mongo', 'redis', 'mssql'].includes(form.engine))
const isAwsHost = computed(() => /\.(rds|docdb)\.amazonaws\.com$/i.test(form.host.trim()) && !/\.(us-gov|cn)-/i.test(form.host))
const importOpen = ref(false)
const importProfile = ref('')
const importRegion = ref('')
const importing = ref(false)
const importError = ref('')
const importResult = ref(null)
const imported = ref(null)
function setAuth(mode) {
  form.auth = mode
  if (mode !== 'password' && form.tls === 'off') form.tls = 'verify'
  if (mode === 'aws-iam' && !localAwsProfiles.value.length) loadLocalAwsProfiles()
  if (mode === 'gcp-iam' && !localGcpConfigs.value.length) loadGcpConfigs()
}
function openImport(provider = 'aws') {
  importProvider.value = provider
  importProfile.value = ''
  importRegion.value = ''
  importResult.value = null
  importError.value = ''
  importOpen.value = true
  if (provider === 'aws' && !localAwsProfiles.value.length) loadLocalAwsProfiles()
  if (provider === 'gcp' && !localGcpConfigs.value.length) loadGcpConfigs()
  refreshIcons()
}
async function listImport() {
  importing.value = true
  importError.value = ''
  importResult.value = null
  try {
    const scope = importProvider.value === 'gcp' ? 'project' : 'region'
    const query = new URLSearchParams({ profile: importProfile.value, ...(importRegion.value.trim() ? { [scope]: importRegion.value.trim() } : {}), ...(isRedis.value ? { what: 'caches' } : {}) })
    importResult.value = await apiFetch(`/api/cloud/mysql/import/${importProvider.value}?${query}`)
  } catch (error) {
    importError.value = error.message
  } finally {
    importing.value = false
  }
}
/** The chosen database fills the form; the person still picks the user KUA signs in as. */
function applyImport(item) {
  form.cloudResource = [item.arn, ...(item.memberArns || []), item.resourceKey].filter(Boolean).join(' ')
  if (item.engine === 'redis') return applyCacheImport(item)
  if (importProvider.value === 'gcp') return applyGcpImport(item)
  const label = awsProfiles.value.find(option => option.id === importProfile.value)?.label || ''
  form.engine = item.engine
  form.host = item.host
  form.port = item.port ? String(item.port) : ''
  form.socket = ''
  if (item.engine !== 'mongo') form.database = item.database || ''
  if (!form.user.trim() && item.masterUser) form.user = item.masterUser
  if (!form.name.trim()) form.name = item.id
  if (!form.group.trim()) form.group = ['AWS', label.replace(/ \(~\/\.aws\)$/, ''), importResult.value?.region].filter(Boolean).join('/')
  form.tls = 'verify'
  form.transport = 'direct'
  if (item.iamAuth && ['mysql', 'mariadb', 'postgres'].includes(item.engine)) {
    form.auth = 'aws-iam'
    form.awsProfile = importProfile.value
    form.awsRegion = importResult.value?.region || ''
  }
  imported.value = item
  importOpen.value = false
}
/** A managed cache (ElastiCache, MemoryDB, Memorystore): endpoint, cluster mode and TLS; the person types the AUTH token or ACL user. */
function applyCacheImport(item) {
  form.host = item.host || ''
  form.port = String(item.port || 6379)
  form.socket = ''
  form.redisMode = item.mode === 'cluster' ? 'cluster' : 'standalone'
  form.redisNodes = ''
  if (!form.name.trim()) form.name = item.id
  const scope = importProvider.value === 'gcp' ? importResult.value?.project : importResult.value?.region
  if (!form.group.trim()) form.group = [importProvider.value === 'gcp' ? 'GCP' : 'AWS', scope, item.region].filter(Boolean).join('/')
  if (item.ca) form.ca = item.ca
  form.tls = item.tls ? (item.ca ? 'verify-ca' : 'verify') : 'off'
  form.transport = 'direct'
  // An ElastiCache or MemoryDB cache: ready for IAM sign-in if the person chooses it.
  if (importProvider.value === 'aws' && ['elasticache', 'serverless', 'memorydb'].includes(item.kind)) {
    form.cacheName = item.id
    form.cacheKind = item.kind
    form.awsProfile = importProfile.value
    form.awsRegion = importResult.value?.region || ''
  }
  imported.value = item
  importOpen.value = false
}
/** A Cloud SQL instance: its address, its own CA (chain only: the certificate names the instance). */
function applyGcpImport(item) {
  form.engine = item.engine
  form.host = item.host || ''
  form.port = String(item.port)
  form.socket = ''
  if (!form.name.trim()) form.name = item.id
  if (!form.group.trim()) form.group = ['GCP', importResult.value?.project, item.region].filter(Boolean).join('/')
  form.ca = item.ca || form.ca
  form.tls = item.ca ? 'verify-ca' : 'verify'
  // The Auth Proxy tab is ready to use with the instance's connection name.
  form.cloudsqlInstance = item.connectionName || ''
  if (!form.gcpProfile) form.gcpProfile = importProfile.value
  form.transport = 'direct'
  if (item.iamAuth) {
    form.auth = 'gcp-iam'
    form.gcpProfile = importProfile.value
  }
  imported.value = item
  importOpen.value = false
}
async function loadLocalAwsProfiles() {
  try { localAwsProfiles.value = await apiFetch('/api/cloud/aws/local-profiles') || [] } catch { localAwsProfiles.value = [] }
}
// The desktop app offers its file picker; in a browser the person types the path.
const canBrowse = typeof window !== 'undefined' && typeof window.kuaElectron?.openFileDialog === 'function'
async function browseFile() {
  const chosen = await window.kuaElectron.openFileDialog({
    title: t('databases.sqlite.browseTitle'),
    filters: [{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3', 'db3', 's3db', 'sl3'] }, { name: t('databases.sqlite.anyFile'), extensions: ['*'] }],
  })
  if (chosen) form.sqlitePath = chosen
}
// A Redis server may have no user: the default one (#547); a MongoDB server may run without authentication (#548).
const canTest = computed(() => (isSqlite.value ? Boolean(form.sqlitePath.trim()) : isDynamo.value ? Boolean(form.awsProfile) : isFirestore.value ? Boolean(form.firestoreEmulator.trim() ? form.gcpProject.trim() : form.gcpProfile) : Boolean((form.host.trim() || form.socket.trim() || viaProxy.value) && (form.user.trim() || isRedis.value || isMongo.value) && (!isSentinel.value || form.redisMaster.trim()) && (!isAwsIam.value || Boolean(form.awsProfile && (!isRedis.value || (form.cacheName.trim() && form.user.trim())))) && (!isGcpIam.value || Boolean(form.gcpProfile)) && (form.transport !== 'ssm' || Boolean(form.awsProfile && form.ssmTarget.trim())) && (!viaProxy.value || Boolean(form.gcpProfile && form.cloudsqlInstance.trim())) && !stringError.value)))
const canSave = computed(() => Boolean(form.name.trim() && canTest.value))

function chooseEngine(id) {
  form.engine = id
}
function stepPort(delta) {
  const current = Number.parseInt(form.port, 10) || defaultPort.value
  form.port = String(Math.min(65535, Math.max(1, current + delta)))
}
function applyString() {
  try {
    const fields = parseConnectionString(connectionString.value)
    stringError.value = ''
    Object.assign(form, {
      engine: fields.engine, host: fields.host, port: fields.port, user: fields.user, database: fields.database, socket: fields.socket,
      ...(fields.password ? { password: fields.password } : {}),
      ...(fields.tls ? { tls: fields.tls } : {}),
      ...(fields.engine === 'mongo' ? { mongoMode: fields.mongoMode, mongoHosts: fields.mongoHosts, replicaSet: fields.replicaSet, authSource: fields.authSource } : {}),
      ...(fields.engine === 'mssql' ? { mssqlInstance: fields.mssqlInstance || '', ...(fields.mssqlAuth ? { mssqlAuth: fields.mssqlAuth } : {}) } : {}),
    })
  } catch (error) {
    stringError.value = ['empty', 'scheme', 'host'].includes(error.message) ? error.message : 'invalid'
  }
}
function onStringToggle() {
  stringError.value = ''
  if (useString.value) connectionString.value = form.host || form.socket ? buildConnectionString(form) : ''
}

/** The keys of a SQLite file, a DynamoDB or a Firestore connection: no server, user or tunnel settings. */
function serverlessKeys() {
  const common = { MYSQL_ENVIRONMENT: form.environment, MYSQL_AI_LEVEL: form.level, DB_TRANSPORT: 'direct' }
  if (isFirestore.value) return { DB_ENGINE: 'firestore', DB_GCP_PROFILE: form.gcpProfile, DB_GCP_PROJECT: form.gcpProject.trim(), DB_FIRESTORE_DATABASE: form.firestoreDatabase.trim(), DB_FIRESTORE_EMULATOR: form.firestoreEmulator.trim(), DB_FIRESTORE_WRITE_PROFILE: form.firestoreEmulator.trim() || form.firestoreWriteProfile !== 'emulator' ? form.firestoreWriteProfile : '', MYSQL_MASK_COLUMNS: form.maskColumns.trim(), ...common }
  if (isSqlite.value) return { DB_ENGINE: 'sqlite', DB_SQLITE_PATH: form.sqlitePath.trim(), DB_SQLITE_WRITES: form.sqliteWrites ? 'true' : 'false', MYSQL_MASK_COLUMNS: form.maskColumns.trim(), ...common }
  return { DB_ENGINE: 'dynamodb', DB_AWS_PROFILE: form.awsProfile, DB_AWS_REGION: form.awsRegion.trim(), DB_DYNAMODB_ENDPOINT: form.dynamoEndpoint.trim(), DB_DYNAMODB_WRITE_PROFILE: form.dynamoWriteProfile, MYSQL_MASK_COLUMNS: form.maskColumns.trim(), ...common }
}

/** The profile keys of the form; on edit, only what changed, and never a blank password. */
function keysOf() {
  const keys = noTransport.value ? serverlessKeys() : {
    DB_ENGINE: form.engine,
    MYSQL_HOST: form.socket.trim() ? '' : form.host.trim(),
    MYSQL_PORT: form.socket.trim() ? '' : String(form.port || '').trim(),
    MYSQL_USER: form.user.trim(),
    MYSQL_SOCKET: form.socket.trim(),
    MYSQL_DATABASE: form.database.trim(),
    MYSQL_TLS: form.socket.trim() ? 'off' : form.tls,
    MYSQL_CA_PEM: form.tls !== 'off' && !form.socket.trim() ? form.ca.trim() : '',
    MYSQL_ENVIRONMENT: form.environment,
    MYSQL_AI_LEVEL: form.level,
    MYSQL_AGENT_SCHEMAS: form.agentSchemas.trim(),
    MYSQL_MASK_COLUMNS: form.maskColumns.trim(),
    MYSQL_WRITE_USER: form.writeUser.trim(),
    MYSQL_ALLOW_DDL: form.allowDdl ? 'true' : 'false',
    DB_TRANSPORT: form.transport,
    DB_AUTH: isIam.value ? form.auth : '',
    DB_GCP_PROFILE: isGcpIam.value || viaProxy.value ? form.gcpProfile : '',
    DB_CLOUDSQL_INSTANCE: viaProxy.value ? form.cloudsqlInstance.trim() : '',
    DB_CLOUD_RESOURCE: form.cloudResource,
    DB_CLOUDSQL_PRIVATE_IP: viaProxy.value && form.cloudsqlPrivateIp ? 'true' : '',
    // One AWS profile signs IAM tokens and starts the SSM session (#551).
    DB_AWS_PROFILE: isAwsIam.value || form.transport === 'ssm' ? form.awsProfile : '',
    DB_AWS_REGION: isAwsIam.value || form.transport === 'ssm' ? form.awsRegion.trim() : '',
    DB_CACHE_NAME: isAwsIam.value && isRedis.value ? form.cacheName.trim() : '',
    DB_CACHE_KIND: isAwsIam.value && isRedis.value ? form.cacheKind : '',
    DB_SSM_TARGET: form.transport === 'ssm' ? form.ssmTarget.trim() : '',
    ...(isRedis.value ? {
      DB_REDIS_MODE: form.redisMode,
      DB_REDIS_MASTER: isSentinel.value ? form.redisMaster.trim() : '',
      DB_REDIS_SENTINELS: isSentinel.value ? form.redisSentinels.trim() : '',
      DB_REDIS_SENTINEL_USER: isSentinel.value ? form.sentinelUser.trim() : '',
      DB_REDIS_NODES: isCluster.value ? form.redisNodes.trim() : '',
      // Redis Cluster has database 0 only.
      ...(isCluster.value ? { MYSQL_DATABASE: '' } : {}),
    } : {}),
    ...(isMongo.value ? {
      DB_MONGO_SRV: isSrv.value ? 'true' : '',
      DB_MONGO_HOSTS: form.mongoMode === 'replicaset' ? form.mongoHosts.trim() : '',
      DB_MONGO_REPLICA_SET: form.mongoMode === 'replicaset' ? form.replicaSet.trim() : '',
      DB_MONGO_AUTH_SOURCE: form.authSource.trim(),
      // A MongoDB connection reads every database it may; an SRV name has no port.
      MYSQL_DATABASE: '', MYSQL_SOCKET: '',
      ...(isSrv.value ? { MYSQL_PORT: '' } : {}),
    } : {}),
    ...(isMssql.value ? {
      DB_MSSQL_AUTH: form.mssqlAuth,
      DB_MSSQL_INSTANCE: form.mssqlInstance.trim(),
      DB_MSSQL_DOMAIN: form.mssqlAuth === 'ntlm' ? form.mssqlDomain.trim() : '',
      DB_MSSQL_TENANT: form.mssqlAuth.startsWith('entra') ? form.mssqlTenant.trim() : '',
      // SQL Server connects over TCP.
      MYSQL_SOCKET: '',
    } : {}),
  }
  if (noTransport.value) return isEdit.value
    ? Object.fromEntries(Object.entries(keys).filter(([key, value]) => String(original[key] ?? '') !== value))
    : Object.fromEntries(Object.entries(keys).filter(([key, value]) => value !== '' && !(key === 'DB_TRANSPORT' && value === 'direct')))
  if (isSentinel.value && form.sentinelPassword) keys.DB_REDIS_SENTINEL_PASSWORD = form.sentinelPassword
  if (form.transport === 'ssh') {
    Object.assign(keys, { DB_SSH_HOST: form.sshHost.trim(), DB_SSH_PORT: String(form.sshPort || '').trim(), DB_SSH_USER: form.sshUser.trim(), DB_SSH_HOST_KEY: form.sshHostKey })
    if (form.sshAuth === 'password' && form.sshPassword) Object.assign(keys, { DB_SSH_PASSWORD: form.sshPassword, ...(stored.DB_SSH_PRIVATE_KEY ? { DB_SSH_PRIVATE_KEY: '', DB_SSH_PASSPHRASE: '' } : {}) })
    if (form.sshAuth === 'key' && form.sshPrivateKey) Object.assign(keys, { DB_SSH_PRIVATE_KEY: form.sshPrivateKey.trim(), ...(stored.DB_SSH_PASSWORD ? { DB_SSH_PASSWORD: '' } : {}) })
    if (form.sshAuth === 'key' && form.sshPassphrase) keys.DB_SSH_PASSPHRASE = form.sshPassphrase
  } else if (!['direct', 'ssm', 'cloudsql-proxy'].includes(form.transport)) {
    Object.assign(keys, { DB_PROXY_HOST: form.proxyHost.trim(), DB_PROXY_PORT: String(form.proxyPort || '').trim(), DB_PROXY_USER: form.proxyUser.trim() })
    if (form.proxyPassword) keys.DB_PROXY_PASSWORD = form.proxyPassword
  }
  if (form.password && !isIam.value) keys.MYSQL_PASSWORD = form.password
  if (form.writePassword) keys.MYSQL_WRITE_PASSWORD = form.writePassword
  if (!isEdit.value) return Object.fromEntries(Object.entries(keys).filter(([key, value]) => value !== '' && !(key === 'DB_TRANSPORT' && value === 'direct') && !(key === 'DB_REDIS_MODE' && value === 'standalone')))
  return Object.fromEntries(Object.entries(keys).filter(([key, value]) => String(original[key] ?? '') !== value))
}

async function test() {
  testing.value = true
  result.value = null
  saveError.value = ''
  try {
    const keys = keysOf()
    const body = isEdit.value ? { profileId: props.profileId, keys } : { keys }
    result.value = await apiFetch('/api/cloud/mysql/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  } catch (error) {
    result.value = { ok: false, error: error.message, code: 'failed' }
  } finally {
    testing.value = false
    refreshIcons()
  }
  return result.value
}

/** Saves the connection; with connect, tests it first and saves only when it answers. */
async function save(connect) {
  saveError.value = ''
  if (connect) {
    const tested = await test()
    if (!tested?.ok) return
  }
  saving.value = true
  try {
    const payload = { name: form.name.trim(), category: form.group.trim(), keys: keysOf() }
    const savedProfile = isEdit.value
      ? await envStore.updateProfile(props.profileId, payload)
      : await envStore.createProfile({ ...payload, provider: 'mysql' })
    if (!savedProfile) {
      saveError.value = envStore.error || t('databases.connect.saveFailed')
      return
    }
    emit(connect ? 'connect' : 'saved', savedProfile.id)
  } finally {
    saving.value = false
  }
}

async function load() {
  Object.assign(form, blank())
  imported.value = null
  importOpen.value = false
  importResult.value = null
  importError.value = ''
  savedLevel.value = ''
  Object.assign(stored, NO_SECRETS())
  original = {}
  activeTab.value = 'main'
  useString.value = false
  connectionString.value = ''
  stringError.value = ''
  result.value = null
  saveError.value = ''
  if (!props.profileId) return refreshIcons()
  const profile = envStore.profiles.find(item => item.id === props.profileId)
  form.name = profile?.name || ''
  form.group = profile?.category || ''
  try {
    const data = await apiFetch('/api/cloud/mysql/connection', { headers: { 'X-Profile-Id': props.profileId } })
    const settings = data.settings || {}
    original = { ...settings }
    Object.assign(stored, data.stored || {})
    Object.assign(form, {
      engine: READY_ENGINES.has(settings.DB_ENGINE) ? settings.DB_ENGINE : 'mysql',
      host: settings.MYSQL_HOST || '', port: settings.MYSQL_PORT || '', user: settings.MYSQL_USER || '',
      database: settings.MYSQL_DATABASE || '', socket: settings.MYSQL_SOCKET || '',
      tls: TLS_MODES.includes(String(settings.MYSQL_TLS || '').toLowerCase()) ? String(settings.MYSQL_TLS).toLowerCase() : 'verify',
      ca: settings.MYSQL_CA_PEM || '',
      environment: settings.MYSQL_ENVIRONMENT || 'development', level: settings.MYSQL_AI_LEVEL || '0',
      agentSchemas: settings.MYSQL_AGENT_SCHEMAS || '', maskColumns: settings.MYSQL_MASK_COLUMNS || '',
      writeUser: settings.MYSQL_WRITE_USER || '', allowDdl: ['1', 'true', 'yes'].includes(String(settings.MYSQL_ALLOW_DDL || '').toLowerCase()),
      transport: TRANSPORT_TABS.has(String(settings.DB_TRANSPORT || '').toLowerCase()) ? String(settings.DB_TRANSPORT).toLowerCase() : 'direct',
      sshHost: settings.DB_SSH_HOST || '', sshPort: settings.DB_SSH_PORT || '', sshUser: settings.DB_SSH_USER || '', sshHostKey: settings.DB_SSH_HOST_KEY || '',
      sshAuth: data.stored?.DB_SSH_PRIVATE_KEY ? 'key' : 'password',
      proxyHost: settings.DB_PROXY_HOST || '', proxyPort: settings.DB_PROXY_PORT || '', proxyUser: settings.DB_PROXY_USER || '',
      cacheName: settings.DB_CACHE_NAME || '', cacheKind: ['serverless', 'memorydb'].includes(settings.DB_CACHE_KIND) ? settings.DB_CACHE_KIND : 'elasticache',
      redisMode: ['sentinel', 'cluster'].includes(String(settings.DB_REDIS_MODE || '').toLowerCase()) ? String(settings.DB_REDIS_MODE).toLowerCase() : 'standalone',
      redisNodes: settings.DB_REDIS_NODES || '',
      redisMaster: settings.DB_REDIS_MASTER || '', redisSentinels: settings.DB_REDIS_SENTINELS || '', sentinelUser: settings.DB_REDIS_SENTINEL_USER || '',
      mongoMode: ['1', 'true', 'yes', 'on'].includes(String(settings.DB_MONGO_SRV || '').toLowerCase()) ? 'srv' : settings.DB_MONGO_HOSTS || settings.DB_MONGO_REPLICA_SET ? 'replicaset' : 'standalone',
      mongoHosts: settings.DB_MONGO_HOSTS || '', replicaSet: settings.DB_MONGO_REPLICA_SET || '', authSource: settings.DB_MONGO_AUTH_SOURCE || '',
      mssqlAuth: MSSQL_AUTHS.includes(settings.DB_MSSQL_AUTH) ? settings.DB_MSSQL_AUTH : 'sql', mssqlInstance: settings.DB_MSSQL_INSTANCE || '',
      mssqlDomain: settings.DB_MSSQL_DOMAIN || '', mssqlTenant: settings.DB_MSSQL_TENANT || '',
      sqlitePath: settings.DB_SQLITE_PATH || '',
      sqliteWrites: ['1', 'true', 'yes', 'on'].includes(String(settings.DB_SQLITE_WRITES || '').toLowerCase()),
      awsProfile: settings.DB_AWS_PROFILE || '', awsRegion: settings.DB_AWS_REGION || '', dynamoEndpoint: settings.DB_DYNAMODB_ENDPOINT || '', dynamoWriteProfile: settings.DB_DYNAMODB_WRITE_PROFILE || '',
      auth: ['aws-iam', 'gcp-iam'].includes(settings.DB_AUTH) ? settings.DB_AUTH : 'password',
      gcpProfile: settings.DB_GCP_PROFILE || '',
      gcpProject: settings.DB_GCP_PROJECT || '', firestoreDatabase: settings.DB_FIRESTORE_DATABASE || '', firestoreEmulator: settings.DB_FIRESTORE_EMULATOR || '', firestoreWriteProfile: settings.DB_FIRESTORE_WRITE_PROFILE || '',
      cloudsqlInstance: settings.DB_CLOUDSQL_INSTANCE || '', cloudsqlPrivateIp: settings.DB_CLOUDSQL_PRIVATE_IP === 'true',
      cloudResource: settings.DB_CLOUD_RESOURCE || '',
      ssmTarget: settings.DB_SSM_TARGET || '',
    })
    savedLevel.value = form.level
    // What the form shows for a key that was never stored counts as unchanged.
    for (const [key, value] of Object.entries({ MYSQL_TLS: form.tls, MYSQL_ENVIRONMENT: form.environment, MYSQL_AI_LEVEL: form.level, MYSQL_ALLOW_DDL: form.allowDdl ? 'true' : 'false', DB_ENGINE: form.engine, DB_TRANSPORT: form.transport, ...(form.engine === 'redis' ? { DB_REDIS_MODE: form.redisMode } : {}), ...(form.engine === 'mssql' ? { DB_MSSQL_AUTH: form.mssqlAuth } : {}) })) {
      if (original[key] === undefined) original[key] = value
    }
  } catch (error) {
    saveError.value = error.message
  }
  refreshIcons()
}

/** Pins the SSH host key the person just compared, and tests again with it. */
function trustHostKey(fingerprint) {
  form.sshHostKey = fingerprint
  return test()
}

function refreshIcons() {
  nextTick(() => createIcons({ icons }))
}

watch(() => [props.show, props.profileId], ([show]) => { if (show) load() }, { immediate: true })
watch(activeTab, refreshIcons)
// A SQLite file takes no tunnel: leaving a transport tab or setting behind would hide it.
watch(noTransport, none => { if (none && TRANSPORT_TABS.has(activeTab.value)) activeTab.value = 'main'; refreshIcons() })
watch(() => isDynamo.value || isAwsIam.value || activeTab.value === 'ssm', needs => { if (needs && !localAwsProfiles.value.length) loadLocalAwsProfiles() }, { immediate: true })
watch(() => isGcpIam.value || isFirestore.value || activeTab.value === 'cloudsql-proxy', needs => { if (needs && !localGcpConfigs.value.length) loadGcpConfigs() }, { immediate: true })

defineExpose({ form, keysOf })
</script>

<style scoped>
.db-connect { width: min(760px, 96vw); max-height: 92vh; display: flex; flex-direction: column; }
.db-body { display: flex; flex-direction: column; gap: 12px; }
.db-row { display: flex; gap: 12px; flex-wrap: wrap; }
.db-grow { flex: 1 1 220px; }
.db-port { flex: 0 0 170px; }
.db-file { display: flex; gap: 8px; }
.db-file .ctrl-input { flex: 1; }
.db-stepper { display: flex; gap: 4px; align-items: center; }
.db-stepper input { text-align: center; }
.db-required { color: var(--red, #f87171); }
.db-engines { display: flex; flex-wrap: wrap; gap: 6px; }
.db-engine { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--text); cursor: pointer; font-size: 13px; }
.db-engine :deep(svg) { width: 14px; height: 14px; }
.db-engine.active { border-color: var(--accent, #0ea5e9); background: color-mix(in srgb, var(--accent, #0ea5e9) 18%, transparent); }
.db-engine:disabled { opacity: .45; cursor: not-allowed; }
.db-soon { font-size: 10px; opacity: .8; }
.db-tabs :deep(svg) { width: 13px; height: 13px; vertical-align: -2px; }
.db-switch { display: inline-flex; gap: 8px; align-items: center; font-size: 13px; }
.db-result { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border); font-size: 13px; }
.db-result.ok { border-color: color-mix(in srgb, var(--green, #22c55e) 60%, transparent); }
.db-result.bad { border-color: color-mix(in srgb, var(--red, #ef4444) 60%, transparent); }
.db-grants { margin: 4px 0 0; font-size: 11px; white-space: pre-wrap; max-height: 140px; overflow: auto; }
.db-spacer { flex: 1; }
.db-on { color: var(--green, #22c55e); font-size: 9px; margin-left: 2px; }
.db-hostkey { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.db-hostkey code { font-size: 12px; word-break: break-all; }
.modal-header { display: flex; align-items: center; justify-content: space-between; }
.modal-header .btn-close { margin-left: auto; }
.db-label { display: inline-flex; align-items: baseline; gap: 6px; }
.db-import { display: grid; gap: 6px; }
.db-import-buttons { display: flex; gap: 8px; }
.db-import-list { align-self: flex-end; }
.db-import-error { margin: 0; font-size: 12px; }
.db-import-items { display: grid; gap: 4px; max-height: 220px; overflow: auto; }
.db-import-item { display: grid; gap: 1px; text-align: left; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-panel); color: inherit; cursor: pointer; font-size: 12px; }
.db-import-item:hover:not(:disabled) { border-color: var(--accent); }
.db-import-item:disabled { opacity: 0.5; cursor: not-allowed; }
.db-import-item span, .db-import-item small { color: var(--text-dim); }
.db-import-done { margin: 0; font-size: 12px; color: var(--green, #22c55e); }
.db-linked { margin: 0; font-size: 12px; }
.db-linked .btn-link { background: none; border: none; padding: 0; color: var(--accent, #2f81f7); cursor: pointer; font-size: inherit; text-decoration: underline; }
.db-seg { display: inline-flex; flex-wrap: wrap; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; align-self: flex-start; }
.db-seg-btn { display: inline-flex; align-items: center; gap: 5px; padding: 5px 12px; background: transparent; color: var(--text-dim, #94a3b8); border: 0; border-right: 1px solid var(--border); cursor: pointer; font-size: 13px; }
.db-seg-btn:last-child { border-right: 0; }
.db-seg-btn:hover:not(:disabled) { color: var(--text); }
.db-seg-btn.active { background: color-mix(in srgb, var(--accent, #0ea5e9) 22%, transparent); color: var(--text); }
.db-seg-btn:disabled { opacity: .45; cursor: not-allowed; }
.modal-header :deep(svg) { width: 16px; height: 16px; vertical-align: -3px; }
</style>
