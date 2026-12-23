<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @mousedown.self="$emit('close')">
      <div class="modal-box" style="width:540px">
        <div class="modal-header">
          <span>{{ isEdit ? t('profile.editTitle') : t('profile.createTitle') }}</span>
          <button class="btn-close" @click="$emit('close')">✕</button>
        </div>

        <div class="modal-body" style="display:flex;flex-direction:column;gap:14px">
          <!-- Name -->
          <label class="field-label">
            {{ t('profile.nameLabel') }}
            <input v-model="form.name" class="ctrl-input" :placeholder="t('profm.namePlaceholder')" />
          </label>

          <!-- Category -->
          <label class="field-label">
            {{ t('profile.categoryLabel') }} <span class="text-dim" style="font-weight:normal">{{ t('profile.categoryHint') }}</span>
            <input v-model="form.category" class="ctrl-input" :placeholder="t('profm.categoryPlaceholder')" />
          </label>

          <!-- Provider -->
          <label class="field-label">
            {{ t('profile.providerLabel') }}
            <select v-model="form.provider" class="ctrl-select" :disabled="isEdit" @change="gcpAuthMode = 'sa'; awsAuthMode = 'manual'">
              <option value="gcp">Google Cloud (GCP)</option>
              <option value="aws">Amazon Web Services (AWS)</option>
              <option value="vercel">Vercel</option>
              <option value="proxmox">Proxmox VE</option>
              <option value="mysql">MySQL / MariaDB</option>
              <option value="generic">{{ t('profm.generic') }}</option>
            </select>
          </label>
          <button class="btn sm credential-guide-link" type="button" @click="openCredentialGuide">
            {{ t('profile.credentialsGuide') }}
          </button>

          <!-- GCP auth mode toggle -->
          <template v-if="form.provider === 'gcp' && !isEdit">
            <div class="auth-mode-tabs">
              <button
                :class="['auth-mode-tab', { active: gcpAuthMode === 'sa' }]"
                @click="gcpAuthMode = 'sa'"
              >Service Account JSON</button>
              <button
                :class="['auth-mode-tab', { active: gcpAuthMode === 'gcloud' }]"
                data-test="gcloud-auth-mode"
                @click="gcpAuthMode = 'gcloud'; loadGcloudConfigs(); loadGcloudAccounts()"
              >{{ t('profm.gcloudCli') }}</button>
            </div>
          </template>

          <!-- AWS auth mode toggle -->
          <template v-if="form.provider === 'aws'">
            <div class="auth-mode-tabs">
              <button
                :class="['auth-mode-tab', { active: awsAuthMode === 'manual' }]"
                @click="awsAuthMode = 'manual'"
              >{{ t('profm.awsManual') }}</button>
              <button
                :class="['auth-mode-tab', { active: awsAuthMode === 'sso' }]"
                @click="switchToAwsSso"
              >{{ t('profm.awsSso') }}</button>
            </div>
          </template>

          <!-- Key fields — dynamic per provider / mode -->
          <div style="display:flex;flex-direction:column;gap:10px">

            <!-- GCP → Service Account -->
            <template v-if="form.provider === 'gcp' && (isEdit || gcpAuthMode === 'sa')">
              <div class="field-label" style="margin-bottom:4px">
                {{ t('profm.keys') }}
                <span class="text-dim" style="font-weight:normal"> ({{ isEdit ? t('profm.keepExisting') : t('profm.required') }})</span>
              </div>
              <label class="field-label">
                GCP_PROJECT_ID
                <input v-model="form.keys.GCP_PROJECT_ID" class="ctrl-input" placeholder="my-project-id" />
              </label>
              <label class="field-label">
                GCP_SERVICE_ACCOUNT_JSON
                <textarea v-model="form.keys.GCP_SERVICE_ACCOUNT_JSON" class="ctrl-input code-input"
                  rows="6" :placeholder="t('profm.saJsonPlaceholder')" />
              </label>
            </template>

            <!-- GCP → gcloud CLI auto-auth -->
            <template v-else-if="form.provider === 'gcp' && gcpAuthMode === 'gcloud'">
              <!-- Info banner -->
              <div class="gcloud-info-box">
                <strong>{{ t('profm.gcloudAuthTitle') }}</strong><br/>
                {{ t('profm.gcloudAuthBody') }}
                <code>gcloud auth print-access-token</code> {{ t('profm.gcloudAuthEach') }}
              </div>

              <!-- Existing configs list -->
              <div class="field-label" style="margin-bottom:2px">{{ t('profm.existingConfigs') }}</div>
              <div v-if="gcloudConfigsLoading" class="text-dim" style="font-size:12px;padding:4px 0">{{ t('common.loading') }}</div>
              <div v-else-if="!gcloudConfigs.length" class="text-dim" style="font-size:12px;padding:4px 0">
                {{ t('profm.noConfigs') }}
              </div>
              <div v-else class="gcloud-config-list">
                <div
                  v-for="c in gcloudConfigs"
                  :key="c.name"
                  :class="['gcloud-config-row', { selected: gcpSelectedConfig === c.name }]"
                  @click="gcpSelectedConfig = c.name; form.name = form.name || c.name; loadGcloudProjects(c.name)"
                >
                  <div class="gcloud-config-name">
                    {{ c.name }}
                    <span v-if="c.isActive" class="gcloud-badge">{{ t('profm.active') }}</span>
                  </div>
                  <div class="gcloud-config-meta text-dim">
                    {{ c.account || t('profm.noAccount') }}
                    {{ c.project ? ` · ${c.project}` : '' }}
                  </div>
                  <button v-if="c.project" class="btn sm danger" type="button" data-test="unset-gcloud-project" :title="t('profm.unsetProjectHint')" @click.stop="unsetGcloudProject(c.name)">{{ t('profm.removeProject') }}</button>
                </div>
              </div>

              <!-- Refresh configs -->
              <button class="btn sm" @click="loadGcloudConfigs" :disabled="gcloudConfigsLoading">
                {{ t('profm.refreshList') }}
              </button>

              <!-- Add a project by ID without relying on the project list. -->
              <div class="field-label" style="margin-top:6px">{{ t('profm.addProjectById') }}</div>
              <div class="text-dim" style="font-size:12px">{{ t('profm.projectIdHint') }}</div>
              <div style="display:flex;gap:8px">
                <label class="field-label" style="flex:1;margin:0">
                  {{ t('profm.configName') }}
                  <input v-model="gcpNewConfigName" data-test="gcloud-config-name" class="ctrl-input" :placeholder="t('profm.configNamePlaceholder')" />
                </label>
                <label class="field-label" style="flex:1;margin:0">
                  {{ t('profm.projectId') }}
                  <input v-model="gcpNewConfigProject" data-test="gcloud-project-id" class="ctrl-input" placeholder="my-gcp-project" />
                </label>
              </div>

              <!-- Account selector (already-authenticated accounts) -->
              <label class="field-label" style="margin:0">
                {{ t('profm.googleAccount') }}
                <div style="display:flex;gap:6px;align-items:center">
                  <select v-model="gcpNewConfigAccount" class="ctrl-select" style="flex:1" @change="loadGcloudProjects('', gcpNewConfigAccount)">
                    <option value="">{{ t('profm.newAccount') }}</option>
                    <option v-for="a in gcloudAccounts" :key="a.account" :value="a.account">
                      {{ a.account }}{{ a.status === 'ACTIVE' ? ' ★' : '' }}
                    </option>
                  </select>
                  <button class="btn sm" :disabled="gcloudConfigsLoading" @click="loadGcloudAccounts" :title="t('profm.refreshAccounts')">↻</button>
                </div>
              </label>

              <label v-if="gcpProjectOptions.length" class="field-label" style="margin:0">
                {{ t('profm.availableProjects') }}
                <select v-model="gcpNewConfigProject" class="ctrl-select" data-test="gcloud-project-select">
                  <option value="">{{ t('profm.chooseProject') }}</option>
                  <option v-for="project in gcpProjectOptions" :key="project.id" :value="project.id">
                    {{ project.name ? `${project.name} (${project.id})` : project.id }}{{ project.state ? ` · ${project.state}` : '' }}
                  </option>
                </select>
              </label>
              <span v-if="gcpProjectsLoading" class="text-dim" style="font-size:12px">{{ t('common.loading') }}</span>
              <span v-else-if="gcpProjectsError" class="text-dim" style="font-size:12px">{{ gcpProjectsError }}</span>

              <!-- Action buttons: create config (existing account) OR gcloud auth login (new account) -->
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <button
                  class="btn primary"
                  data-test="add-gcloud-project"
                  :disabled="!gcpNewConfigName.trim() || gcpCreatePending"
                  @click="createGcloudConfig"
                >
                  {{ gcpCreatePending ? t('profm.creating') : (gcpNewConfigProject.trim() ? t('profm.addProject') : t('profm.createConfig')) }}
                </button>
                <span class="text-dim" style="font-size:11px">{{ t('profm.or') }}</span>
                <button
                  class="btn"
                  :disabled="gcloudLoginPending"
                  @click="launchGcloudLogin"
                >
                  {{ gcloudLoginPending ? t('profm.openingBrowser') : t('profm.authNewAccount') }}
                </button>
              </div>
              <span v-if="gcloudLoginMsg" :class="gcloudLoginErr ? 'text-red' : 'text-dim'" style="font-size:12px">
                {{ gcloudLoginMsg }}
              </span>

              <!-- Select config to use -->
              <div v-if="gcloudConfigs.length" style="margin-top:4px">
                <label class="field-label">
                  {{ t('profm.useConfig') }}
                  <select v-model="gcpSelectedConfig" class="ctrl-select" @change="loadGcloudProjects(gcpSelectedConfig)">
                    <option value="">{{ t('profm.select') }}</option>
                    <option v-for="c in gcloudConfigs" :key="c.name" :value="c.name">
                      {{ c.name }}{{ c.account ? ` (${c.account})` : '' }}{{ c.project ? ` · ${c.project}` : '' }}
                    </option>
                  </select>
                </label>
              </div>
            </template>

            <!-- Proxmox VE fields (#195) -->
            <template v-else-if="form.provider === 'proxmox'">
              <div class="gcloud-info-box" data-test="proxmox-token-hint">{{ t('proxmox.tokenHint') }}</div>
              <label class="field-label">
                PROXMOX_URL
                <input v-model="form.keys.PROXMOX_URL" class="ctrl-input" placeholder="https://pve.example.lan:8006" data-test="proxmox-url" />
              </label>
              <label class="field-label">
                PROXMOX_TOKEN_ID
                <input v-model="form.keys.PROXMOX_TOKEN_ID" class="ctrl-input" placeholder="kua@pve!readonly" data-test="proxmox-token-id" />
              </label>
              <label class="field-label">
                PROXMOX_TOKEN_SECRET
                <input v-model="form.keys.PROXMOX_TOKEN_SECRET" class="ctrl-input" type="password" placeholder="••••••••-••••-••••-••••-••••••••••••" data-test="proxmox-token-secret" />
              </label>
              <div class="auth-mode-tabs">
                <button type="button" :class="['auth-mode-tab', { active: proxmoxTlsMode === 'pinned' }]" @click="proxmoxTlsMode = 'pinned'">{{ t('proxmox.tls.fingerprint') }}</button>
                <button type="button" :class="['auth-mode-tab', { active: proxmoxTlsMode === 'ca' }]" @click="proxmoxTlsMode = 'ca'">{{ t('proxmox.tls.ca') }}</button>
                <button type="button" :class="['auth-mode-tab', { active: proxmoxTlsMode === 'system' }]" @click="proxmoxTlsMode = 'system'">{{ t('proxmox.tls.system') }}</button>
              </div>
              <template v-if="proxmoxTlsMode === 'pinned'">
                <button class="btn sm" type="button" :disabled="!form.keys.PROXMOX_URL.trim() || proxmoxCertificateLoading" data-test="proxmox-read-certificate" @click="readProxmoxCertificate">
                  {{ proxmoxCertificateLoading ? t('common.loading') : t('proxmox.tls.read') }}
                </button>
                <div v-if="proxmoxCertificate" class="gcloud-info-box" data-test="proxmox-certificate">
                  <div>{{ t('proxmox.tls.presented', { subject: proxmoxCertificate.subject || '—', issuer: proxmoxCertificate.issuer || '—' }) }}</div>
                  <code style="word-break:break-all">{{ proxmoxCertificate.fingerprint }}</code>
                  <div class="text-dim">{{ t('proxmox.tls.compare') }}</div>
                  <button class="btn sm primary" type="button" data-test="proxmox-pin" @click="pinProxmoxCertificate">{{ t('proxmox.tls.pin') }}</button>
                </div>
                <span v-if="proxmoxCertificateError" class="profile-validation-error">{{ proxmoxCertificateError }}</span>
                <label class="field-label">
                  PROXMOX_TLS_FINGERPRINT
                  <input v-model="form.keys.PROXMOX_TLS_FINGERPRINT" class="ctrl-input" placeholder="AB:CD:…" data-test="proxmox-fingerprint" />
                </label>
              </template>
              <label v-else-if="proxmoxTlsMode === 'ca'" class="field-label">
                PROXMOX_CA_PEM
                <textarea v-model="form.keys.PROXMOX_CA_PEM" class="ctrl-input code-input" rows="5" placeholder="-----BEGIN CERTIFICATE-----" />
              </label>
              <span v-else class="text-dim" style="font-size:12px">{{ t('proxmox.tls.systemHint') }}</span>
            </template>

            <!-- MySQL / MariaDB fields (#532) -->
            <template v-else-if="form.provider === 'mysql'">
              <div class="gcloud-info-box" data-test="mysql-user-hint">{{ t('mysql.form.userHint') }}</div>
              <div class="mysql-form-row">
                <label class="field-label">
                  MYSQL_HOST
                  <input v-model="form.keys.MYSQL_HOST" class="ctrl-input" placeholder="db.example.lan" data-test="mysql-host" />
                </label>
                <label class="field-label mysql-port">
                  MYSQL_PORT
                  <input v-model="form.keys.MYSQL_PORT" class="ctrl-input" inputmode="numeric" placeholder="3306" data-test="mysql-port" />
                </label>
              </div>
              <label class="field-label">
                MYSQL_USER
                <input v-model="form.keys.MYSQL_USER" class="ctrl-input" placeholder="kua_ro" autocomplete="off" data-test="mysql-user" />
              </label>
              <label class="field-label">
                MYSQL_PASSWORD
                <input v-model="form.keys.MYSQL_PASSWORD" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="isEdit ? t('mysql.form.keepPassword') : ''" data-test="mysql-password" />
              </label>
              <template v-if="!isEdit">
                <div class="auth-mode-tabs" data-test="mysql-tls-modes">
                  <button v-for="mode in MYSQL_TLS_MODES" :key="mode" type="button" :class="['auth-mode-tab', { active: mysqlTlsMode === mode }]" :data-test="`mysql-tls-${mode}`" @click="mysqlTlsMode = mode">{{ t(`mysql.tls.${mode}`) }}</button>
                </div>
                <span class="text-dim" style="font-size:12px">{{ t(`mysql.tls.${mysqlTlsMode}Hint`) }}</span>
              </template>
              <label v-if="isEdit || mysqlTlsMode !== 'off'" class="field-label">
                MYSQL_CA_PEM <small v-if="mysqlTlsMode === 'verify'" class="text-dim">{{ t('mysql.form.optional') }}</small>
                <textarea v-model="form.keys.MYSQL_CA_PEM" class="ctrl-input code-input" rows="4" placeholder="-----BEGIN CERTIFICATE-----" data-test="mysql-ca" />
              </label>
              <label class="field-label">
                {{ t('mysql.form.environment') }}
                <select v-model="form.keys.MYSQL_ENVIRONMENT" class="ctrl-select" data-test="mysql-environment">
                  <option v-if="isEdit" value="">{{ t('mysql.form.unchanged') }}</option>
                  <option value="development">{{ t('mysql.form.env.development') }}</option>
                  <option value="staging">{{ t('mysql.form.env.staging') }}</option>
                  <option value="production">{{ t('mysql.form.env.production') }}</option>
                </select>
              </label>
              <label class="field-label">
                {{ t('mysql.policy.title') }}
                <select v-model="form.keys.MYSQL_AI_LEVEL" class="ctrl-select" data-test="mysql-ai-level">
                  <option v-if="isEdit" value="">{{ t('mysql.form.unchanged') }}</option>
                  <option v-for="level in ['0', '1', '2', '3']" :key="level" :value="level">{{ level }} · {{ t(`mysql.policy.level.${level}`) }}</option>
                </select>
              </label>
              <span class="text-dim" style="font-size:12px">{{ t('mysql.policy.modelProvider') }}</span>
              <label class="field-label">
                {{ t('mysql.form.agentSchemas') }} <small class="text-dim">{{ t('mysql.form.optional') }}</small>
                <input v-model="form.keys.MYSQL_AGENT_SCHEMAS" class="ctrl-input" :placeholder="isEdit ? t('mysql.form.keepStored') : 'shop, crm'" data-test="mysql-agent-schemas" />
                <small class="text-dim">{{ t('mysql.form.agentSchemasHint') }}</small>
              </label>
              <label class="field-label">
                {{ t('mysql.form.maskColumns') }} <small class="text-dim">{{ t('mysql.form.optional') }}</small>
                <input v-model="form.keys.MYSQL_MASK_COLUMNS" class="ctrl-input" :placeholder="isEdit ? t('mysql.form.keepStored') : 'salary, diagnosis'" data-test="mysql-mask-columns" />
                <small class="text-dim">{{ t('mysql.form.maskColumnsHint') }}</small>
              </label>
              <details class="mysql-writer" data-test="mysql-writer">
                <summary>{{ t('mysql.form.writer') }}</summary>
                <span class="text-dim" style="font-size:12px">{{ t('mysql.form.writerHint') }}</span>
                <div class="mysql-form-row">
                  <label class="field-label">
                    MYSQL_WRITE_USER
                    <input v-model="form.keys.MYSQL_WRITE_USER" class="ctrl-input" autocomplete="off" :placeholder="isEdit ? t('mysql.form.keepStored') : 'kua_rw'" data-test="mysql-write-user" />
                  </label>
                  <label class="field-label">
                    {{ t('mysql.form.allowDdl') }}
                    <select v-model="form.keys.MYSQL_ALLOW_DDL" class="ctrl-select" data-test="mysql-allow-ddl">
                      <option v-if="isEdit" value="">{{ t('mysql.form.unchanged') }}</option>
                      <option value="false">{{ t('mysql.no') }}</option>
                      <option value="true">{{ t('mysql.yes') }}</option>
                    </select>
                  </label>
                </div>
                <label class="field-label">
                  MYSQL_WRITE_PASSWORD
                  <input v-model="form.keys.MYSQL_WRITE_PASSWORD" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="isEdit ? t('mysql.form.keepPassword') : ''" data-test="mysql-write-password" />
                </label>
                <span class="text-dim" style="font-size:12px">{{ t('mysql.form.allowDdlHint') }}</span>
              </details>
            </template>

            <!-- Vercel fields -->
            <template v-else-if="form.provider === 'vercel'">
              <!-- OAuth button — only available inside Electron -->
              <div v-if="isElectron && !isEdit" style="display:flex;flex-direction:column;gap:6px;margin-bottom:12px">
                <button
                  class="btn primary"
                  style="justify-content:center;gap:8px;background:#000;border-color:#333;color:#fff"
                  :disabled="oauthPending"
                  @click="startVercelOAuth"
                >
                  <!-- Vercel triangle logo -->
                  <svg width="14" height="12" viewBox="0 0 76 65" fill="currentColor"><path d="M37.5274 0L75.0548 65H0L37.5274 0Z"/></svg>
                  {{ oauthPending ? t('profm.waitingAuth') : t('profm.connectVercel') }}
                </button>
                <span v-if="oauthErrorMsg" class="text-red" style="font-size:12px">{{ oauthErrorMsg }}</span>
                <div style="display:flex;align-items:center;gap:8px;font-size:11px;color:var(--text-dim)">
                  <hr style="flex:1;border-color:var(--border)" />
                  {{ t('profm.orManual') }}
                  <hr style="flex:1;border-color:var(--border)" />
                </div>
              </div>
              <div class="field-label" style="margin-bottom:4px">
                {{ t('profm.keys') }}
                <span class="text-dim" style="font-weight:normal"> ({{ isEdit ? t('profm.keepExisting') : t('profm.required') }})</span>
              </div>
              <label class="field-label">
                VERCEL_API_TOKEN
                <input
                  v-model="form.keys.VERCEL_API_TOKEN"
                  class="ctrl-input"
                  type="password"
                  :aria-invalid="!isEdit && !form.keys.VERCEL_API_TOKEN.trim()"
                  placeholder="••••••••••••••••••••"
                />
                <span v-if="!isEdit && !form.keys.VERCEL_API_TOKEN.trim()" class="profile-validation-error">
                  {{ t('profile.vercelTokenRequired') }}
                </span>
              </label>
              <label class="field-label">
                VERCEL_TEAM_ID
                <span class="text-dim" style="font-weight:normal;font-size:11px"> {{ t('profm.teamOptional') }}</span>
                <input v-model="form.keys.VERCEL_TEAM_ID" class="ctrl-input" placeholder="team_XXXXXXXXXXXX" />
              </label>
            </template>

            <!-- AWS → manual keys -->
            <template v-else-if="form.provider === 'aws' && awsAuthMode === 'manual'">
              <div class="field-label" style="margin-bottom:4px">
                {{ t('profm.keys') }}
                <span class="text-dim" style="font-weight:normal"> ({{ isEdit ? t('profm.keepExisting') : t('profm.required') }})</span>
              </div>
              <label class="field-label">
                AWS_ACCESS_KEY_ID
                <input v-model="form.keys.AWS_ACCESS_KEY_ID" class="ctrl-input" placeholder="AKIAIOSFODNN7EXAMPLE" />
              </label>
              <label class="field-label">
                AWS_SECRET_ACCESS_KEY
                <input v-model="form.keys.AWS_SECRET_ACCESS_KEY" class="ctrl-input" type="password" placeholder="••••••••••••••••••••" />
              </label>
              <label class="field-label">
                AWS_SESSION_TOKEN
                <span class="text-dim" style="font-weight:normal;font-size:11px"> {{ t('profm.sessionTokenOptional') }}</span>
                <textarea v-model="form.keys.AWS_SESSION_TOKEN" class="ctrl-input code-input" rows="3"
                  :placeholder="t('profm.sessionTokenPlaceholder')"></textarea>
              </label>
              <label class="field-label">
                AWS_DEFAULT_REGION
                <input v-model="form.keys.AWS_DEFAULT_REGION" class="ctrl-input" placeholder="us-east-1" />
              </label>
            </template>

            <!-- AWS → SSO temporary session (IAM Identity Center) -->
            <template v-else-if="form.provider === 'aws' && awsAuthMode === 'sso'">
              <div class="gcloud-info-box">
                <strong>{{ t('profm.ssoTitle') }}</strong><br/>
                {{ t('profm.ssoBody') }}
              </div>

              <!-- Detected SSO profiles from ~/.aws/config -->
              <label class="field-label" style="margin:0">
                {{ t('profm.ssoDetected') }}
                <div style="display:flex;gap:6px;align-items:center">
                  <select v-model="ssoSelectedLocal" class="ctrl-select" style="flex:1" :disabled="ssoBusy">
                    <option value="">{{ t('profm.configureManually') }}</option>
                    <option v-for="p in ssoLocalProfiles" :key="p.name" :value="p.name">
                      {{ p.name }}{{ p.accountId ? ` · ${p.accountId}` : '' }}{{ p.roleName ? ` (${p.roleName})` : '' }}
                    </option>
                  </select>
                  <button class="btn sm" :disabled="ssoBusy" @click="loadSsoLocalProfiles" :title="t('profm.refreshProfiles')">↻</button>
                </div>
              </label>

              <!-- Manual start URL (when no detected profile selected) -->
              <template v-if="!ssoSelectedLocal">
                <label class="field-label" style="margin:0">
                  {{ t('profm.ssoStartUrl') }}
                  <input v-model="ssoStartUrl" class="ctrl-input" :disabled="ssoBusy"
                    :placeholder="t('profm.ssoStartUrlPlaceholder')" />
                </label>
                <label class="field-label" style="margin:0">
                  {{ t('profm.ssoRegion') }}
                  <input v-model="ssoRegionInput" class="ctrl-input" :disabled="ssoBusy" placeholder="us-east-1" />
                </label>
              </template>

              <!-- Login button + status -->
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <button class="btn primary" :disabled="ssoBusy || sso.phase.value === 'waiting'" @click="runSsoLogin">
                  {{ sso.phase.value === 'waiting' ? t('profm.waitingApproval') : t('profm.signInAws') }}
                </button>
                <a v-if="sso.phase.value === 'waiting' && sso.verificationUrl.value"
                   :href="sso.verificationUrl.value" target="_blank"
                   style="font-size:11px;color:var(--accent)">{{ t('profm.reopenLogin') }}</a>
              </div>
              <span v-if="sso.phase.value === 'waiting' && sso.userCode.value" class="text-dim" style="font-size:12px">
                {{ t('profm.verificationCode') }} <code>{{ sso.userCode.value }}</code>
              </span>
              <span v-if="ssoError" class="text-red" style="font-size:12px">{{ ssoError }}</span>

              <!-- Account / role pickers (manual start URL without preconfigured account) -->
              <template v-if="ssoAccounts.length">
                <label class="field-label" style="margin:0">
                  {{ t('profm.awsAccount') }}
                  <select v-model="ssoAccountId" class="ctrl-select" :disabled="ssoBusy">
                    <option value="">{{ t('profm.selectAccount') }}</option>
                    <option v-for="a in ssoAccounts" :key="a.accountId" :value="a.accountId">
                      {{ a.accountName }} ({{ a.accountId }})
                    </option>
                  </select>
                </label>
                <label class="field-label" style="margin:0">
                  {{ t('profm.role') }}
                  <select v-model="ssoRoleName" class="ctrl-select" :disabled="ssoBusy || !ssoAccountId">
                    <option value="">{{ t('profm.selectRole') }}</option>
                    <option v-for="r in ssoSelectedAccountRoles" :key="r" :value="r">{{ r }}</option>
                  </select>
                </label>
                <button class="btn primary" style="align-self:flex-start"
                        :disabled="ssoBusy || !ssoAccountId || !ssoRoleName"
                        @click="captureSsoCredentials(ssoAccountId, ssoRoleName)">
                  {{ ssoBusy ? t('profm.gettingCredentials') : t('profm.getCredentials') }}
                </button>
              </template>

              <!-- Captured credentials summary -->
              <div v-if="ssoCaptured" class="gcloud-info-box" style="border-left-color:var(--green,#3fbf6f)">
                ✅ <strong>{{ t('profm.credentialsCaptured') }}</strong> — {{ t('profm.capturedDetail', { account: ssoMeta.accountId, role: ssoMeta.roleName }) }}<br/>
                {{ t('profm.sessionExpires', { when: formatSsoExpiry(ssoCaptured.expiresAt) }) }}
                {{ t('profm.saveToFinish') }}
              </div>

              <!-- Region (editable, prefilled from the SSO profile) -->
              <label v-if="ssoCaptured" class="field-label" style="margin:0">
                AWS_DEFAULT_REGION
                <input v-model="form.keys.AWS_DEFAULT_REGION" class="ctrl-input" placeholder="us-east-1" />
              </label>
            </template>

            <!-- Generic: dynamic key-value pairs with tags -->
            <template v-else>
              <div
                v-for="(pair, idx) in form.genericPairs"
                :key="idx"
                style="border:1px solid var(--border,#333);border-radius:6px;padding:8px 10px;display:flex;flex-direction:column;gap:6px"
              >
                <div style="display:flex;gap:8px;align-items:center">
                  <input v-model="pair.key"   class="ctrl-input" style="flex:1" placeholder="KEY_NAME" />
                  <input v-model="pair.value" class="ctrl-input" style="flex:2" :placeholder="t('profm.valuePlaceholder')" />
                  <button class="btn sm" style="color:var(--red)" @click="removePair(idx)">✕</button>
                </div>
                <!-- Tags for this key -->
                <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">
                  <span
                    v-for="(tag, ti) in pair.tags"
                    :key="ti"
                    style="display:inline-flex;align-items:center;gap:3px;background:var(--bg-alt,#2a2a3a);border:1px solid var(--border,#444);border-radius:12px;padding:1px 8px;font-size:11px"
                  >
                    {{ tag }}
                    <button style="background:none;border:none;cursor:pointer;color:var(--text-dim);font-size:10px;padding:0" @click="removeTag(idx, ti)">✕</button>
                  </span>
                  <input
                    v-model="pair.newTag"
                    class="ctrl-input"
                    style="font-size:11px;padding:1px 6px;height:22px;width:90px"
                    :placeholder="t('profm.tagPlaceholder')"
                    @keydown.enter.prevent="addTag(idx)"
                  />
                  <button class="btn sm" style="padding:0 6px;height:22px;font-size:11px" @click="addTag(idx)">{{ t('profm.add') }}</button>
                </div>
              </div>
              <button class="btn sm" @click="addPair" style="align-self:flex-start">{{ t('profm.addKey') }}</button>
            </template>
          </div>
        </div>

        <div class="modal-footer">
          <button class="btn" @click="$emit('close')">{{ t('action.cancel') }}</button>
          <!-- gcloud mode: "Use Config" instead of "Create Profile" -->
          <template v-if="form.provider === 'gcp' && gcpAuthMode === 'gcloud' && !isEdit">
            <button
              class="btn primary"
              :disabled="!gcpSelectedConfig"
              @click="submitGcloud"
            >{{ t('profm.useSelected') }}</button>
          </template>
          <template v-else>
            <button
              class="btn primary"
              :disabled="!canSave"
              @click="submit"
            >
              {{ isEdit ? t('action.save') : t('profile.saveBtn') }}
            </button>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useI18n } from '../../composables/useI18n.js'
import { api } from '../../composables/useApi'
import { useAwsSso } from '../../composables/useAwsSso.js'
import { settings } from '../../composables/useSettings.js'

const { t } = useI18n()

const props = defineProps({
  show:            { type: Boolean, default: false },
  profile:         { type: Object,  default: null },   // null = create mode
  defaultProvider: { type: String,  default: 'gcp' },  // pre-select provider in create mode
})
const emit = defineEmits(['close', 'save'])

const isEdit = computed(() => !!props.profile)

// ── gcloud CLI mode state ──────────────────────────────────────────────────────
const gcpAuthMode         = ref('sa')         // 'sa' | 'gcloud'
const gcloudConfigs       = ref([])
const gcloudAccounts      = ref([])
const gcpProjectOptions   = ref([])
const gcpProjectsLoading  = ref(false)
const gcpProjectsError    = ref('')
let gcpProjectRequestId = 0
const gcloudConfigsLoading = ref(false)
const gcpSelectedConfig   = ref('')
const gcpNewConfigName    = ref('')
const gcpNewConfigProject = ref('')
const gcpNewConfigAccount = ref('')
const gcpCreatePending    = ref(false)
const gcloudLoginPending  = ref(false)
const gcloudLoginMsg      = ref('')
const gcloudLoginErr      = ref(false)

// ── AWS SSO mode state ─────────────────────────────────────────────────────────
const awsAuthMode      = ref('manual')   // 'manual' | 'sso'
const sso              = useAwsSso()
const ssoLocalProfiles = ref([])
const ssoSelectedLocal = ref('')         // name of a detected ~/.aws/config profile, '' = manual
const ssoStartUrl      = ref('')
const ssoRegionInput   = ref('us-east-1')
const ssoAccounts      = ref([])
const ssoAccountId     = ref('')
const ssoRoleName      = ref('')
const ssoBusy          = ref(false)
const ssoError         = ref('')
const ssoCaptured      = ref(null)       // { expiresAt } once credentials are filled in
const ssoMeta          = ref(null)       // { startUrl, ssoRegion, accountId, roleName, expiresAt }
let   ssoActive        = null            // { startUrl, ssoRegion, defaultRegion } of the running login

const ssoSelectedAccountRoles = computed(() =>
  ssoAccounts.value.find(a => a.accountId === ssoAccountId.value)?.roles || [])

function resetSsoState() {
  sso.reset()
  ssoSelectedLocal.value = ''
  ssoStartUrl.value      = ''
  ssoRegionInput.value   = 'us-east-1'
  ssoAccounts.value      = []
  ssoAccountId.value     = ''
  ssoRoleName.value      = ''
  ssoBusy.value          = false
  ssoError.value         = ''
  ssoCaptured.value      = null
  ssoMeta.value          = null
  ssoActive              = null
}

function switchToAwsSso() {
  awsAuthMode.value = 'sso'
  loadSsoLocalProfiles()
}

async function loadSsoLocalProfiles() {
  ssoLocalProfiles.value = await sso.fetchLocalSsoProfiles()
  // Preselect when there is exactly one detected profile
  if (ssoLocalProfiles.value.length === 1 && !ssoSelectedLocal.value)
    ssoSelectedLocal.value = ssoLocalProfiles.value[0].name
}

async function runSsoLogin() {
  ssoError.value    = ''
  ssoAccounts.value = []
  ssoCaptured.value = null

  let startUrl = ssoStartUrl.value.trim()
  let region   = ssoRegionInput.value.trim() || 'us-east-1'
  let accountId = '', roleName = '', defaultRegion = ''
  const localProf = ssoLocalProfiles.value.find(p => p.name === ssoSelectedLocal.value)
  if (localProf) {
    startUrl      = localProf.startUrl
    region        = localProf.ssoRegion
    accountId     = localProf.accountId
    roleName      = localProf.roleName
    defaultRegion = localProf.region
  }
  if (!startUrl) { ssoError.value = t('profm.ssoNeedStart'); return }

  ssoBusy.value = true
  ssoActive     = { startUrl, ssoRegion: region, defaultRegion }
  try {
    await sso.startLogin({ startUrl, ssoRegion: region })
    if (accountId && roleName) {
      await captureSsoCredentials(accountId, roleName)
    } else {
      ssoAccounts.value = await sso.fetchAccounts()
      if (ssoAccounts.value.length === 1) {
        ssoAccountId.value = ssoAccounts.value[0].accountId
        if (ssoAccounts.value[0].roles.length === 1) {
          ssoRoleName.value = ssoAccounts.value[0].roles[0]
          await captureSsoCredentials(ssoAccountId.value, ssoRoleName.value)
        }
      }
    }
  } catch (e) {
    if (e.message !== 'cancelled') ssoError.value = e.message
  } finally {
    ssoBusy.value = false
  }
}

async function captureSsoCredentials(accountId, roleName) {
  ssoBusy.value  = true
  ssoError.value = ''
  try {
    const creds = await sso.fetchCredentials(accountId, roleName)
    form.value.keys.AWS_ACCESS_KEY_ID     = creds.accessKeyId
    form.value.keys.AWS_SECRET_ACCESS_KEY = creds.secretAccessKey
    form.value.keys.AWS_SESSION_TOKEN     = creds.sessionToken
    if (!form.value.keys.AWS_DEFAULT_REGION)
      form.value.keys.AWS_DEFAULT_REGION = ssoActive?.defaultRegion || 'us-east-1'
    if (!form.value.name.trim())
      form.value.name = ssoSelectedLocal.value || `aws-sso-${accountId}`
    ssoMeta.value = {
      startUrl:  ssoActive.startUrl,
      ssoRegion: ssoActive.ssoRegion,
      accountId, roleName,
      expiresAt: creds.expiration,
    }
    ssoCaptured.value = { expiresAt: creds.expiration }
  } catch (e) {
    ssoError.value = e.message
  } finally {
    ssoBusy.value = false
  }
}

function formatSsoExpiry(epochMs) {
  if (!epochMs) return t('profm.soon')
  const d    = new Date(epochMs)
  const mins = Math.max(0, Math.round((epochMs - Date.now()) / 60000))
  const rel  = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
  return t('profm.expiryAt', { time: d.toLocaleTimeString(), rel })
}

async function loadGcloudConfigs() {
  gcloudConfigsLoading.value = true
  try {
    const res = await fetch('/api/cloud/gcp/gcloud-configs')
    gcloudConfigs.value = await res.json()
  } catch {
    gcloudConfigs.value = []
  } finally {
    gcloudConfigsLoading.value = false
  }
}

async function loadGcloudAccounts() {
  try {
    const res = await fetch('/api/cloud/gcp/gcloud-accounts')
    gcloudAccounts.value = await res.json()
    const active = gcloudAccounts.value.find(account => account.status === 'ACTIVE')
    if (active) {
      gcpNewConfigAccount.value = active.account
      await loadGcloudProjects('', active.account)
    }
  } catch {
    gcloudAccounts.value = []
  }
}

async function loadGcloudProjects(configName = '', account = '') {
  const requestId = ++gcpProjectRequestId
  if (!configName && !account) {
    gcpProjectOptions.value = []
    gcpProjectsError.value = ''
    gcpProjectsLoading.value = false
    return
  }
  gcpProjectsLoading.value = true
  gcpProjectsError.value = ''
  try {
    const query = configName ? '' : `?account=${encodeURIComponent(account)}`
    const headers = configName ? { 'X-Profile-Id': `local:${configName}` } : {}
    const res = await fetch(`/api/cloud/gcp/projects${query}`, { headers })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || t('profm.projectListFailed'))
    if (requestId === gcpProjectRequestId) gcpProjectOptions.value = Array.isArray(data) ? data : []
  } catch (e) {
    if (requestId === gcpProjectRequestId) {
      gcpProjectOptions.value = []
      gcpProjectsError.value = e.message
    }
  } finally {
    if (requestId === gcpProjectRequestId) gcpProjectsLoading.value = false
  }
}

async function unsetGcloudProject(name) {
  if (!window.confirm(t('profm.unsetProjectConfirm', { name }))) return
  try {
    const res = await fetch(`/api/cloud/gcp/gcloud-configs/${encodeURIComponent(name)}/unset-project`, { method: 'POST' })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || t('profm.removeProjectFailed'))
    gcloudLoginMsg.value = t('profm.projectRemoved', { name })
    gcloudLoginErr.value = false
    await loadGcloudConfigs()
  } catch (e) {
    gcloudLoginMsg.value = e.message
    gcloudLoginErr.value = true
  }
}

async function createGcloudConfig() {
  const name    = gcpNewConfigName.value.trim()
  const project = gcpNewConfigProject.value.trim()
  const account = gcpNewConfigAccount.value
  if (!name) return

  gcpCreatePending.value = true
  gcloudLoginMsg.value   = ''
  gcloudLoginErr.value   = false
  try {
    const res  = await fetch('/api/cloud/gcp/gcloud-configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, project: project || undefined, account: account || undefined }),
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || t('profm.createConfigFailed'))
    gcloudLoginMsg.value = project
      ? t('profm.projectAdded', { project, name })
      : t('profm.configCreated', { name })
    await loadGcloudConfigs()
    gcpSelectedConfig.value = name
    await loadGcloudProjects('', account)
  } catch (e) {
    gcloudLoginMsg.value = e.message
    gcloudLoginErr.value = true
  } finally {
    gcpCreatePending.value = false
  }
}

async function launchGcloudLogin() {
  gcloudLoginPending.value = true
  gcloudLoginMsg.value     = ''
  gcloudLoginErr.value     = false
  try {
    const body = {}
    if (gcpNewConfigName.value.trim()) body.configName = gcpNewConfigName.value.trim()
    const res  = await fetch('/api/cloud/gcp/gcloud-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || t('profm.gcloudLoginFailed'))
    gcloudLoginMsg.value = data.message || t('profm.browserOpened')
    setTimeout(() => { loadGcloudConfigs(); loadGcloudAccounts() }, 4000)
  } catch (e) {
    gcloudLoginMsg.value = e.message
    gcloudLoginErr.value = true
  } finally {
    gcloudLoginPending.value = false
  }
}

function submitGcloud() {
  if (!gcpSelectedConfig.value) return
  // Emit a special save event with gcpAuthMode = 'gcloud' and profileId = 'local:<configName>'
  // App.vue's handleConnectionSave will pick this up and call selectProfile instead of createProfile
  emit('save', {
    gcpAuthMode: 'gcloud',
    profileId:   `local:${gcpSelectedConfig.value}`,
    provider:    'gcp',
  })
}

// ── Regular profile form ───────────────────────────────────────────────────────
// Proxmox VE (#195): URL, API token and how the server certificate is verified.
const PROXMOX_KEYS = () => ({ PROXMOX_URL: '', PROXMOX_TOKEN_ID: '', PROXMOX_TOKEN_SECRET: '', PROXMOX_TLS_FINGERPRINT: '', PROXMOX_CA_PEM: '' })
const proxmoxTlsMode = ref('pinned')
// MySQL / MariaDB (#532): host, read-only user, TLS mode, environment and what agents may do.
// TLS is verified unless the person turns it off; agents start at level 0 (off).
const MYSQL_TLS_MODES = ['verify', 'verify-ca', 'off']
const MYSQL_KEYS = () => ({ MYSQL_HOST: '', MYSQL_PORT: '', MYSQL_USER: '', MYSQL_PASSWORD: '', MYSQL_CA_PEM: '', MYSQL_ENVIRONMENT: 'development', MYSQL_AI_LEVEL: '0', MYSQL_AGENT_SCHEMAS: '', MYSQL_MASK_COLUMNS: '', MYSQL_WRITE_USER: '', MYSQL_WRITE_PASSWORD: '', MYSQL_ALLOW_DDL: 'false' })
const mysqlTlsMode = ref('verify')
const proxmoxCertificate = ref(null)
const proxmoxCertificateError = ref('')
const proxmoxCertificateLoading = ref(false)

/** Reads the certificate the server presents (no credential is sent), to compare and pin it. */
async function readProxmoxCertificate() {
  proxmoxCertificate.value = null
  proxmoxCertificateError.value = ''
  proxmoxCertificateLoading.value = true
  try {
    proxmoxCertificate.value = await api('GET', `/api/cloud/proxmox/fingerprint?url=${encodeURIComponent(form.value.keys.PROXMOX_URL.trim())}`)
  } catch (e) {
    proxmoxCertificateError.value = e.message
  } finally {
    proxmoxCertificateLoading.value = false
  }
}
function pinProxmoxCertificate() {
  if (proxmoxCertificate.value?.fingerprint) form.value.keys.PROXMOX_TLS_FINGERPRINT = proxmoxCertificate.value.fingerprint
}
const defaultForm = () => ({
  name:     '',
  category: '',
  provider: props.defaultProvider || 'gcp',
  keys: {
    GCP_PROJECT_ID: '',
    GCP_SERVICE_ACCOUNT_JSON: '',
    AWS_ACCESS_KEY_ID: '',
    AWS_SECRET_ACCESS_KEY: '',
    AWS_SESSION_TOKEN: '',
    AWS_DEFAULT_REGION: '',
    VERCEL_API_TOKEN: '',
    VERCEL_TEAM_ID: '',
    ...PROXMOX_KEYS(),
    ...MYSQL_KEYS(),
  },
  genericPairs: [{ key: '', value: '', tags: [], newTag: '' }],
})

const form = ref(defaultForm())

watch(() => props.show, (v) => {
  if (!v) return
  // Reset gcloud state each time modal opens
  gcpAuthMode.value         = 'sa'
  gcpSelectedConfig.value   = ''
  gcpNewConfigName.value    = ''
  gcpNewConfigProject.value = ''
  gcpNewConfigAccount.value = ''
  gcloudLoginMsg.value      = ''
  gcloudLoginErr.value      = false
  gcloudConfigs.value       = []
  gcloudAccounts.value      = []
  awsAuthMode.value         = 'manual'
  proxmoxTlsMode.value      = 'pinned'
  mysqlTlsMode.value        = 'verify'
  proxmoxCertificate.value  = null
  proxmoxCertificateError.value = ''
  resetSsoState()

  if (props.profile) {
    form.value = {
      name:     props.profile.name,
      category: props.profile.category || '',
      provider: props.profile.provider,
      keys: {
        GCP_PROJECT_ID: '',
        GCP_SERVICE_ACCOUNT_JSON: '',
        AWS_ACCESS_KEY_ID: '',
        AWS_SECRET_ACCESS_KEY: '',
        AWS_SESSION_TOKEN: '',
        AWS_DEFAULT_REGION: '',
        VERCEL_API_TOKEN: '',
        VERCEL_TEAM_ID: '',
        ...PROXMOX_KEYS(),
        // Stored values come masked: an edit changes the environment and the agent level only
        // when the person picks one, never back to the defaults.
        ...MYSQL_KEYS(), MYSQL_ENVIRONMENT: '', MYSQL_AI_LEVEL: '', MYSQL_ALLOW_DDL: '',
      },
      genericPairs: props.profile.keyNames?.map(k => ({
        key: k, value: '', tags: props.profile.meta?.[k]?.tags?.slice() || [], newTag: '',
      })) || [{ key: '', value: '', tags: [], newTag: '' }],
    }
  } else {
    form.value = defaultForm()   // uses props.defaultProvider
  }
})

const canSave = computed(() => {
  if (!form.value.name.trim()) return false
  // SSO mode on a new profile: credentials must be captured before saving
  if (form.value.provider === 'aws' && awsAuthMode.value === 'sso' && !isEdit.value && !ssoCaptured.value)
    return false
  if (form.value.provider === 'vercel' && !isEdit.value && !form.value.keys.VERCEL_API_TOKEN.trim())
    return false
  if (form.value.provider === 'proxmox' && !isEdit.value) {
    const keys = form.value.keys
    if (!keys.PROXMOX_URL.trim() || !keys.PROXMOX_TOKEN_ID.trim() || !keys.PROXMOX_TOKEN_SECRET.trim()) return false
    // A self-signed Proxmox needs its certificate pinned or its CA; never an unverified connection.
    if (proxmoxTlsMode.value === 'pinned' && !keys.PROXMOX_TLS_FINGERPRINT.trim()) return false
    if (proxmoxTlsMode.value === 'ca' && !keys.PROXMOX_CA_PEM.trim()) return false
  }
  if (form.value.provider === 'mysql' && !isEdit.value) {
    const keys = form.value.keys
    if (!keys.MYSQL_HOST.trim() || !keys.MYSQL_USER.trim()) return false
    if (keys.MYSQL_PORT.trim() && !/^\d{1,5}$/.test(keys.MYSQL_PORT.trim())) return false
    if (mysqlTlsMode.value === 'verify-ca' && !keys.MYSQL_CA_PEM.trim()) return false
  }
  return true
})

function openCredentialGuide() {
  const languagePath = settings.lang === 'es' ? '/es' : ''
  const provider = form.value.provider === 'generic' ? '' : `#${form.value.provider}`
  const url = `https://lnavarrocarter.github.io/kuadashboard${languagePath}/guide/credentials${provider}`
  if (window.kuaElectron?.openExternal) window.kuaElectron.openExternal(url)
  else window.open(url, '_blank', 'noopener,noreferrer')
}

function addPair()       { form.value.genericPairs.push({ key: '', value: '', tags: [], newTag: '' }) }
function removePair(idx) { form.value.genericPairs.splice(idx, 1) }

function addTag(idx) {
  const pair = form.value.genericPairs[idx]
  const t = pair.newTag.trim()
  if (t && !pair.tags.includes(t)) pair.tags.push(t)
  pair.newTag = ''
}
function removeTag(pairIdx, tagIdx) {
  form.value.genericPairs[pairIdx].tags.splice(tagIdx, 1)
}

function submit() {
  const { name, category, provider, keys, genericPairs } = form.value
  let finalKeys = {}
  let finalMeta = {}

  if (provider === 'gcp') {
    if (keys.GCP_PROJECT_ID)            finalKeys.GCP_PROJECT_ID = keys.GCP_PROJECT_ID
    if (keys.GCP_SERVICE_ACCOUNT_JSON)  finalKeys.GCP_SERVICE_ACCOUNT_JSON = keys.GCP_SERVICE_ACCOUNT_JSON
  } else if (provider === 'aws') {
    if (keys.AWS_ACCESS_KEY_ID)         finalKeys.AWS_ACCESS_KEY_ID = keys.AWS_ACCESS_KEY_ID
    if (keys.AWS_SECRET_ACCESS_KEY)     finalKeys.AWS_SECRET_ACCESS_KEY = keys.AWS_SECRET_ACCESS_KEY
    if (keys.AWS_SESSION_TOKEN)         finalKeys.AWS_SESSION_TOKEN = keys.AWS_SESSION_TOKEN.trim()
    if (keys.AWS_DEFAULT_REGION)        finalKeys.AWS_DEFAULT_REGION = keys.AWS_DEFAULT_REGION
    // SSO connection info: lets the session alert renew credentials with one click
    if (ssoMeta.value)                  finalMeta.__sso = { ...ssoMeta.value }
  } else if (provider === 'vercel') {
    if (keys.VERCEL_API_TOKEN)          finalKeys.VERCEL_API_TOKEN = keys.VERCEL_API_TOKEN
    if (keys.VERCEL_TEAM_ID)            finalKeys.VERCEL_TEAM_ID = keys.VERCEL_TEAM_ID
  } else if (provider === 'mysql') {
    for (const key of ['MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER', 'MYSQL_ENVIRONMENT', 'MYSQL_AI_LEVEL', 'MYSQL_AGENT_SCHEMAS', 'MYSQL_MASK_COLUMNS', 'MYSQL_WRITE_USER', 'MYSQL_ALLOW_DDL']) if (keys[key].trim()) finalKeys[key] = keys[key].trim()
    // The password is kept as typed: spaces can be part of it.
    if (keys.MYSQL_PASSWORD) finalKeys.MYSQL_PASSWORD = keys.MYSQL_PASSWORD
    if (keys.MYSQL_WRITE_PASSWORD) finalKeys.MYSQL_WRITE_PASSWORD = keys.MYSQL_WRITE_PASSWORD
    if (!isEdit.value) finalKeys.MYSQL_TLS = mysqlTlsMode.value
    if ((isEdit.value || mysqlTlsMode.value !== 'off') && keys.MYSQL_CA_PEM.trim()) finalKeys.MYSQL_CA_PEM = keys.MYSQL_CA_PEM.trim()
  } else if (provider === 'proxmox') {
    for (const key of ['PROXMOX_URL', 'PROXMOX_TOKEN_ID', 'PROXMOX_TOKEN_SECRET']) if (keys[key].trim()) finalKeys[key] = keys[key].trim()
    if (proxmoxTlsMode.value === 'pinned' && keys.PROXMOX_TLS_FINGERPRINT.trim()) finalKeys.PROXMOX_TLS_FINGERPRINT = keys.PROXMOX_TLS_FINGERPRINT.trim()
    if (proxmoxTlsMode.value === 'ca' && keys.PROXMOX_CA_PEM.trim()) finalKeys.PROXMOX_CA_PEM = keys.PROXMOX_CA_PEM.trim()
  } else {
    for (const pair of genericPairs) {
      if (pair.key.trim()) {
        finalKeys[pair.key.trim()] = pair.value
        if (pair.tags.length) finalMeta[pair.key.trim()] = { tags: pair.tags }
      }
    }
  }

  emit('save', { name: name.trim(), category: category.trim(), provider, keys: finalKeys, meta: finalMeta })
}

// ── Vercel OAuth ───────────────────────────────────────────────────────────────
const isElectron   = typeof window !== 'undefined' && !!window.kuaElectron
const oauthPending = ref(false)
const oauthErrorMsg = ref('')
let oauthHandlers  = []

function startVercelOAuth() {
  if (!window.kuaElectron?.startVercelOAuth) return
  oauthErrorMsg.value = ''
  oauthPending.value = true
  const name = form.value.name.trim() || 'Vercel'
  window.kuaElectron.startVercelOAuth(name)
}

onMounted(() => {
  if (!isElectron) return

  const successHandler = window.kuaElectron.onVercelOAuthComplete?.((profile) => {
    oauthPending.value = false
    oauthErrorMsg.value = ''
    // Emit save with the profile returned by the backend OAuth callback
    // App.vue treats this as a "select existing profile" event
    emit('save', { oauthProfile: profile, provider: 'vercel' })
    emit('close')
  })

  const errorHandler = window.kuaElectron.onVercelOAuthError?.((msg) => {
    oauthPending.value = false
    oauthErrorMsg.value = msg || t('profm.vercelOauthFailed')
  })

  if (successHandler) oauthHandlers.push(['vercel:oauth-complete', successHandler])
  if (errorHandler)   oauthHandlers.push(['vercel:oauth-error', errorHandler])
})

onUnmounted(() => {
  for (const [channel, handler] of oauthHandlers) {
    window.kuaElectron?.removeListener?.(channel, handler)
  }
  oauthHandlers = []
})
</script>

<style scoped>
.mysql-form-row { display: grid; grid-template-columns: 1fr 110px; gap: 8px; }
.mysql-writer { display: grid; gap: 8px; }
.mysql-writer > summary { cursor: pointer; font-size: 13px; }
.mysql-writer .mysql-form-row { grid-template-columns: 1fr 140px; }
/* Auth mode tabs */
.auth-mode-tabs {
  display: flex;
  gap: 4px;
  background: var(--bg-alt, #1e1e2e);
  border: 1px solid var(--border, #333);
  border-radius: 8px;
  padding: 4px;
}
.credential-guide-link {
  align-self: flex-start;
  color: var(--accent);
}
.profile-validation-error {
  color: var(--red);
  font-size: 11px;
  font-weight: 400;
}
.auth-mode-tab {
  flex: 1;
  padding: 6px 10px;
  border: none;
  border-radius: 5px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  background: transparent;
  color: var(--text-dim, #888);
  transition: background 0.15s, color 0.15s;
}
.auth-mode-tab.active {
  background: var(--accent, #5b6ef5);
  color: #fff;
}
.auth-mode-tab:hover:not(.active) {
  background: var(--bg, #2a2a3a);
  color: var(--text, #ddd);
}

/* gcloud info box */
.gcloud-info-box {
  background: var(--bg-alt, #1e1e2e);
  border: 1px solid var(--border, #333);
  border-left: 3px solid var(--accent, #5b6ef5);
  border-radius: 6px;
  padding: 10px 12px;
  font-size: 12px;
  color: var(--text-dim, #aaa);
  line-height: 1.5;
}
.gcloud-info-box code {
  background: var(--bg, #111);
  padding: 1px 5px;
  border-radius: 3px;
  font-size: 11px;
  color: var(--text, #ddd);
}

/* gcloud config list */
.gcloud-config-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 150px;
  overflow-y: auto;
}
.gcloud-config-row {
  padding: 7px 10px;
  border: 1px solid var(--border, #333);
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s;
}
.gcloud-config-row:hover {
  background: var(--bg-alt, #2a2a3a);
}
.gcloud-config-row.selected {
  border-color: var(--accent, #5b6ef5);
  background: color-mix(in srgb, var(--accent, #5b6ef5) 12%, transparent);
}
.gcloud-config-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text, #ddd);
  display: flex;
  align-items: center;
  gap: 6px;
}
.gcloud-config-meta {
  font-size: 11px;
  margin-top: 2px;
}
.gcloud-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 10px;
  background: var(--accent, #5b6ef5);
  color: #fff;
  font-weight: 500;
}
.text-red { color: var(--red, #f55); }
</style>
