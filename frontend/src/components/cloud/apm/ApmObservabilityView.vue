<template>
  <div class="apm-view">
    <header v-if="!props.overviewOnly && !props.section" class="apm-toolbar">
      <div class="apm-title">
        <i data-lucide="square-activity"></i>
        <span><strong>{{ t('apm.applications') }}</strong><small>{{ t('apm.subtitle') }}</small></span>
      </div>
      <div class="apm-toolbar-controls">
        <select v-model="store.environment" class="ctrl-input" :title="t('apm.environmentFilter')">
          <option value="">{{ t('apm.allEnvironments') }}</option>
          <option v-for="value in store.environments" :key="value">{{ value }}</option>
        </select>
        <select v-model="store.team" class="ctrl-input" :title="t('apm.teamFilter')">
          <option value="">{{ t('apm.allTeams') }}</option>
          <option v-for="value in store.teams" :key="value">{{ value }}</option>
        </select>
        <div v-if="!props.range" class="range-control" :aria-label="t('apm.metricRange')">
          <button v-for="value in ranges" :key="value" :class="{ active: store.range === value }" @click="setRange(value)">{{ value }}</button>
        </div>
        <button class="btn sm btn-icon" :title="t('apm.refreshLocal')" :disabled="store.loading" @click="refreshLocal">
          <i data-lucide="refresh-cw"></i>
        </button>
        <button class="btn sm primary" @click="setupOpen = true"><i data-lucide="plus"></i> {{ t('apm.addApplication') }}</button>
      </div>
    </header>

    <header v-else-if="props.section !== 'review' && !props.range" class="apm-overview-toolbar">
      <span>{{ t('apm.localStorage', { range: store.range }) }}</span>
      <div class="range-control" :aria-label="t('apm.metricRange')">
        <button v-for="value in ranges" :key="value" :class="{ active: store.range === value }" @click="setRange(value)">{{ value }}</button>
      </div>
      <button class="btn sm btn-icon" :title="t('apm.refreshLocal')" :disabled="store.loading" @click="refreshLocal"><i data-lucide="refresh-cw"></i></button>
    </header>

    <div v-if="store.error" class="alert-error apm-error">{{ store.error }}</div>

    <div :class="['apm-layout', { 'apm-layout--embedded': props.hideApplicationList }]">
      <aside v-if="!props.hideApplicationList" class="application-list">
        <div class="list-heading"><span>{{ t('apm.applications') }}</span><strong>{{ store.filteredApplications.length }}</strong></div>
        <button
          v-for="application in store.filteredApplications"
          :key="application.id"
          :class="['application-row', { active: store.selectedApplicationId === application.id }]"
          @click="chooseApplication(application.id)"
        >
          <span class="application-mark">{{ application.name.slice(0, 2).toUpperCase() }}</span>
          <span class="application-copy">
            <strong>{{ application.name }}</strong>
            <small>{{ [application.environment, application.team].filter(Boolean).join(' / ') || application.region }}</small>
          </span>
          <i v-if="application.pollingEnabled" data-lucide="radio" :title="t('apm.polling')"></i>
        </button>
        <button v-if="!store.filteredApplications.length" class="application-empty" @click="setupOpen = true">
          <i data-lucide="plus"></i><span>{{ t('apm.noApplications') }}</span>
        </button>
      </aside>

      <main ref="mainEl" class="apm-main">
        <div v-if="store.loading && !store.selectedApplication" class="apm-empty">{{ t('apm.loading') }}</div>
        <div v-else-if="!store.selectedApplication" class="apm-empty">
          <i data-lucide="square-activity"></i>
          <strong>{{ t('apm.emptyTitle') }}</strong>
          <span>{{ t('apm.emptyDescription') }}</span>
          <button v-if="!props.overviewOnly" class="btn primary" @click="setupOpen = true"><i data-lucide="plus"></i> {{ t('apm.configureApplication') }}</button>
        </div>

        <template v-else>
          <section v-if="!props.section" class="application-header">
            <div>
              <div class="application-kicker">{{ store.selectedApplication.environment || t('apm.environmentUnset') }}</div>
              <h2>{{ store.selectedApplication.name }}</h2>
              <span>{{ store.selectedApplication.region }}<template v-if="store.selectedApplication.team"> / {{ store.selectedApplication.team }}</template></span>
            </div>
            <div v-if="!props.overviewOnly" class="application-actions">
              <span :class="['collection-state', runStatusClass]">{{ latestRunLabel }}</span>
              <button class="btn sm btn-icon" :title="t('apm.editApplication')" @click="openEditApplication">
                <i data-lucide="pencil"></i>
              </button>
              <button class="btn sm btn-icon danger" :title="t('apm.deleteApplication')" @click="deleteApplicationOpen = true">
                <i data-lucide="trash-2"></i>
              </button>
              <button class="btn sm btn-icon" :title="t('apm.configureThresholds')" @click="openThresholds">
                <i data-lucide="sliders-horizontal"></i>
              </button>
              <button class="btn sm" @click="openArchitectureLink">
                <i data-lucide="network"></i> {{ hasArchitectureLink ? t('apmv.openArchitecture') : t('apmv.linkArchitecture') }}
              </button>
              <button class="btn sm" :disabled="store.loadingKubernetesContexts" @click="openKubernetesPreview">
                <i :data-lucide="store.loadingKubernetesContexts ? 'loader-2' : 'boxes'"></i>
                {{ store.loadingKubernetesContexts ? t('apmv.loadingClusters') : t('apmv.kubernetesPreview') }}
              </button>
              <button class="btn sm" :disabled="store.collecting || !store.topology.resources.length" @click="confirmCollect = true">
                <i :data-lucide="store.collecting ? 'loader-2' : 'cloud-download'"></i>
                {{ store.collecting ? t('apm.collecting') : t('apm.collectNow') }}
              </button>
            </div>
            <div v-else class="apm-overview-collection">
              <span :class="['collection-state', runStatusClass]">{{ latestRunLabel }}</span>
              <button class="btn sm" :disabled="store.collecting || !store.topology.resources.length" @click="confirmCollect = true">
                <i :data-lucide="store.collecting ? 'loader-2' : 'cloud-download'"></i>
                {{ store.collecting ? t('apm.collecting') : t('apm.collectNow') }}
              </button>
            </div>
          </section>

          <section v-if="focusedResource" class="apm-resource-focus">
            <i data-lucide="focus"></i>
            <span><strong>{{ t('apmv.resourceFocus') }}</strong><small>{{ t('apmv.filteredTo', { name: focusedResource.name }) }}</small></span>
          </section>

          <section v-if="props.section !== 'review'" class="apm-status-strip">
            <span><i data-lucide="database"></i> {{ t('apm.localStorage', { range: store.range }) }}</span>
            <span><i data-lucide="layers-3"></i> {{ t('apm.resourcesCount', { count: store.topology.resources.length }) }}</span>
            <span><i data-lucide="gauge"></i> {{ usageLabel }}</span>
            <span :class="{ partial: store.overview?.health?.status === 'degraded' }"><i data-lucide="heart-pulse"></i> {{ healthLabel }}</span>
            <span v-if="store.kubernetesPreview?.applicationId === store.selectedApplicationId"><i data-lucide="boxes"></i> {{ t('apmv.previewUpdated') }}</span>
            <span v-if="store.selectedApplication.architectureProjectIds?.length || store.selectedApplication.architectureProjectId"><i data-lucide="network"></i> {{ t('apmv.architecturesLinked', { n: store.selectedApplication.architectureProjectIds?.length || 1 }) }}</span>
            <span v-if="qualityPartial" class="partial"><i data-lucide="triangle-alert"></i> {{ t('apm.partialData') }}</span>
            <span v-if="kubernetesUsageUnavailable" class="partial"><i data-lucide="circle-alert"></i> {{ t('apm.kubernetesUsageUnavailable') }}</span>
            <span v-else-if="latestRunIssue" class="partial"><i data-lucide="circle-alert"></i> {{ latestRunIssue }}</span>
          </section>

          <section v-if="hasArchitectureLink && !props.overviewOnly && !props.section" class="registry-sync-status">
            <span class="registry-sync-title"><i data-lucide="git-merge"></i> {{ t('apmv.registrySync') }}</span>
            <span v-if="store.syncStatus?.lastSuccessAt" class="registry-sync-item">
              <i data-lucide="check-circle-2"></i> {{ t('apmv.lastSync', { date: new Date(store.syncStatus.lastSuccessAt).toLocaleString() }) }}
              <template v-if="store.syncStatus.lastDurationMs != null"> ({{ store.syncStatus.lastDurationMs }} ms)</template>
            </span>
            <span v-else class="registry-sync-item partial"><i data-lucide="circle-alert"></i> {{ t('apmv.neverSynced') }}</span>
            <span v-if="store.syncStatus?.lastError" class="registry-sync-item partial" :title="store.syncStatus.lastError">
              <i data-lucide="triangle-alert"></i> {{ t('apmv.lastError', { date: new Date(store.syncStatus.lastErrorAt).toLocaleString() }) }}
            </span>
            <button v-if="store.syncStatus?.divergentResourceCount" class="registry-sync-item pending-review" @click="openRegistryResources">
              <i data-lucide="alert-triangle"></i> {{ t('apm.divergentResources', { count: store.syncStatus.divergentResourceCount }) }}
            </button>
            <button
              v-if="store.syncStatus?.divergentRelationshipCount"
              class="registry-sync-item pending-review"
              @click="activeView = 'relationships'"
            >
              <i data-lucide="git-pull-request-arrow"></i>
              {{ t('apm.relationshipsToReview', { count: store.syncStatus.divergentRelationshipCount }) }}
            </button>
            <button class="btn sm" :disabled="store.reconcilingRegistry" @click="reconcileSharedRegistry">
              <i :data-lucide="store.reconcilingRegistry ? 'loader-2' : 'refresh-cw'"></i>
              {{ store.reconcilingRegistry ? t('apmv.reconciling') : t('apmv.retrySync') }}
            </button>
          </section>

          <div v-if="props.section === 'signals'" class="apm-signals-bar">
            <div class="apm-view-tabs">
              <button :class="{ active: activeView === 'overview' }" @click="activeView = 'overview'"><i data-lucide="chart-no-axes-combined"></i> {{ t('apmv.metrics') }}</button>
              <button v-if="!props.hideLogs" :class="{ active: activeView === 'logs' }" @click="activeView = 'logs'"><i data-lucide="scroll-text"></i> {{ t('apmv.logs') }}</button>
              <button v-if="hasTraceResources" :class="{ active: activeView === 'traces' }" @click="activeView = 'traces'">{{ t('apm.traces') }}</button>
              <button v-if="hasArchitectureTraceLink" :class="{ active: activeView === 'distributed-traces' }" @click="activeView = 'distributed-traces'">{{ t('apm.distributedTraces') }}</button>
            </div>
            <span v-if="!props.hideCollect" :class="['collection-state', runStatusClass]">{{ latestRunLabel }}</span>
            <button v-if="!props.hideCollect" class="btn sm" :disabled="store.collecting || !store.topology.resources.length" @click="confirmCollect = true">
              <i :data-lucide="store.collecting ? 'loader-2' : 'cloud-download'"></i>
              {{ store.collecting ? t('apm.collecting') : t('apm.collectNow') }}
            </button>
          </div>
          <div v-if="!props.overviewOnly && !props.section" class="apm-view-tabs">
            <button :class="{ active: activeView === 'overview' }" @click="activeView = 'overview'"><i data-lucide="chart-no-axes-combined"></i> {{ t('apmv.metrics') }}</button>
            <button :class="{ active: activeView === 'logs' }" @click="activeView = 'logs'"><i data-lucide="scroll-text"></i> {{ t('apmv.logs') }}</button>
            <button :class="{ active: activeView === 'topology' }" @click="activeView = 'topology'">{{ t('apm.topology') }}</button>
            <button v-if="hasTraceResources" :class="{ active: activeView === 'traces' }" @click="activeView = 'traces'">{{ t('apm.traces') }}</button>
            <button v-if="hasArchitectureTraceLink" :class="{ active: activeView === 'distributed-traces' }" @click="activeView = 'distributed-traces'">{{ t('apm.distributedTraces') }}</button>
            <button :class="{ active: activeView === 'resources' }" @click="openRegistryResources">{{ t('apm.resources') }}</button>
            <button :class="{ active: activeView === 'relationships' }" @click="activeView = 'relationships'">
              {{ t('apm.relationships') }}
              <span v-if="pendingRelationships.length" class="tab-badge">{{ pendingRelationships.length }}</span>
            </button>
          </div>

          <!-- Review in three parts (#239): what waits for a decision, what the structure analysis found,
               and the relationships already decided (folded). -->
          <template v-if="props.section === 'review'">
            <!-- One status line from the task coordinator (#330), instead of a spinner per part. -->
            <p v-if="activity" class="review-activity" role="status" data-test="review-activity"><span class="review-activity-dot" aria-hidden="true"></span> {{ t(activity) }}</p>
            <section class="review-part" data-test="review-decisions">
              <h3>{{ t('apm.review.decisions') }} <span class="review-count">{{ pendingDecisionCount }}</span></h3>
              <ApmTopologyGraph
                :application-id="store.selectedApplication?.id || ''"
                @logs-cached="store.loadLogHistory"
                review-only
                review-part="decisions"
                :topology="store.topology"
                :selected-resource-id="selectedResourceId"
                :can-analyze-cloud="canAnalyzeCloudTopology"
                :analyzing-cloud="store.analyzingTopology"
                :confirming-suggestions="confirmingSuggestions"
                @confirm-dependency="confirmDependency"
                @confirm-all-dependencies="confirmAllDependencies"
                @analyze-cloud="analyzeCloudTopology"
                @add-cloud-resource="addCloudResource"
                @explain="edge => emit('explain-relationship', { sourceResourceId: edge.sourceResourceId, targetResourceId: edge.targetResourceId, sourceName: edge.source, targetName: edge.target, relationType: edge.relationType, status: 'suggested', confidence: edge.confidence, evidence: edge.evidence || [] })"
              />
              <p v-if="!pendingDecisionCount" class="review-none">{{ t('apm.review.noDecisions') }}</p>
            </section>
          </template>

          <template v-else-if="activeView === 'overview'">
            <ApmProviderMetrics
              :provider="provider"
              :profile-id="profileId"
              :application="store.selectedApplication"
              :resources="visibleResources"
            />
            <section v-for="section in collectedSections" :key="section.key" class="resource-metric-section">
              <header class="resource-metric-header">
                <i :data-lucide="section.icon"></i>
                <h3>{{ section.label }}</h3>
                <span class="resource-metric-count">{{ t('apm.resourcesCount', { count: section.resourceCount }) }}</span>
              </header>

              <div v-if="section.kpis.length" class="kpi-grid compact">
                <div v-for="item in section.kpis" :key="item.id" class="kpi-item">
                  <span>{{ t(item.labelKey, item.params) }}</span>
                  <strong>{{ item.value }}</strong>
                  <small>{{ kpiDetail(item) }}</small>
                </div>
              </div>

              <div v-if="chartsWithData(section).length" class="chart-grid">
                <CloudMetricChart
                  v-for="chart in chartsWithData(section)"
                  :key="seriesKey(chart)"
                  :label="t(chart.labelKey, chart.params)"
                  :unit="chart.unit"
                  :points="store.series[seriesKey(chart)] || []"
                  :color="chart.color"
                  :x-tick-limit="4"
                />
              </div>
              <!-- Charts without data in the range are folded, so the problem comes before empty grids (#239). -->
              <details v-if="emptyCharts(section).length" class="apm-empty-charts" data-test="apm-empty-charts">
                <summary>{{ t('apm.emptyCharts', { n: emptyCharts(section).length }) }}</summary>
                <span>{{ emptyCharts(section).map(chart => t(chart.labelKey, chart.params)).join(' · ') }}</span>
              </details>
            </section>

            <section v-if="store.logHistory" class="resource-metric-section apm-log-history" data-test="apm-log-history">
              <header class="resource-metric-header">
                <i data-lucide="scroll-text"></i>
                <h3>{{ t('apm.logs.historyTitle') }}</h3>
                <span class="resource-metric-count">{{ t('apm.logs.historyWindow', { days: store.logHistory.coverage.limitedToDays }) }}</span>
              </header>
              <div v-if="store.logHistory.points?.length" class="chart-grid">
                <CloudMetricChart
                  :label="t('apm.logs.errorRateSeries')" unit="%" :points="logErrorRatePoints"
                  color="#f85149" show-date :freshness="logHistoryFreshness"
                />
                <CloudMetricChart
                  :label="t('apm.logs.warningRateSeries')" unit="%" :points="logWarningRatePoints"
                  color="#d29922" show-date :freshness="logHistoryFreshness"
                />
              </div>
              <div v-else class="apm-empty compact"><span>{{ t('apm.logs.noHistory') }}</span></div>
              <details v-if="store.logHistory.coverage.uncachedResources.length" class="analysis-disclaimer resource-coverage">
                <summary>{{ t('apm.logs.uncached', { count: store.logHistory.coverage.uncachedResources.length }) }}</summary>
                <ul class="resource-coverage-list">
                  <li v-for="resource in store.logHistory.coverage.uncachedResources" :key="resource.id || resource.name">{{ resource.name }}</li>
                </ul>
              </details>
              <details v-if="store.logHistory.coverage.unavailableScopeResources.length" class="analysis-disclaimer resource-coverage">
                <summary>{{ t('apm.logs.scopeUnavailable', { count: store.logHistory.coverage.unavailableScopeResources.length }) }}</summary>
                <ul class="resource-coverage-list">
                  <li v-for="resource in store.logHistory.coverage.unavailableScopeResources" :key="resource.id || resource.name">{{ resource.name }}</li>
                </ul>
              </details>
            </section>

            <!-- Types with no collector are kept visible as inventory, but must not take a full
                 section each: that space belongs to resources that actually report something. -->
            <section v-if="!props.overviewOnly && topologyOnlySections.length" class="topology-only-strip">
              <i data-lucide="shapes"></i>
              <span class="topology-only-title">{{ t('apm.topologyOnlyTitle') }}</span>
              <span v-for="section in topologyOnlySections" :key="section.key" class="topology-only-item">
                <i :data-lucide="section.icon"></i>{{ section.label }}
                <strong>{{ section.resourceCount }}</strong>
              </span>
            </section>

            <div v-if="!metricSections.length" class="apm-empty compact">
              <i data-lucide="chart-no-axes-combined"></i>
              <strong>{{ t('apm.noMetricsTitle') }}</strong>
              <span>{{ t('apm.noMetricsDescription') }}</span>
            </div>
          </template>

          <ApmTopologyGraph
                :application-id="store.selectedApplication?.id || ''"
                @logs-cached="store.loadLogHistory"
            v-else-if="activeView === 'topology'"
            :topology="store.topology"
            :selected-resource-id="selectedResourceId"
            :can-analyze-cloud="canAnalyzeCloudTopology"
            :analyzing-cloud="store.analyzingTopology"
            :confirming-suggestions="confirmingSuggestions"
            @select="selectResource"
            @confirm-dependency="confirmDependency"
            @confirm-all-dependencies="confirmAllDependencies"
            @analyze-cloud="analyzeCloudTopology"
            @add-cloud-resource="addCloudResource"
            @open-lambda-logs="emit('open-lambda-logs', $event)"
            @open-kubernetes-logs="emit('open-kubernetes-logs', $event)"
          />

          <ApmApplicationLogs
            v-else-if="activeView === 'logs'"
            :provider="provider"
            :profile-id="profileId"
            :application="store.selectedApplication"
            :resources="visibleResources"
            @open-kubernetes-logs="$emit('open-kubernetes-logs', $event)"
            @cache-updated="store.loadLogHistory"
          />

          <ApmProcessTrace
            v-else-if="activeView === 'traces'"
            :result="store.processTrace"
            :loading="store.tracingProcess"
            @trace="traceProcess"
          />

          <ApmDistributedTrace
            v-else-if="activeView === 'distributed-traces'"
            :application="store.selectedApplication"
            :profile-id="props.profileId"
          />

          <section v-if="activeView === 'relationships' || props.section === 'review'" class="relationship-review">
            <p v-if="props.section !== 'review'" class="relationship-intro">{{ t('apm.relationshipsIntro') }}</p>
            <div v-if="!store.registry" class="apm-empty compact">
              <i data-lucide="git-merge"></i>
              <span>{{ t('apm.relationshipsUnavailable') }}</span>
            </div>
            <template v-else>
              <div v-if="pendingRelationships.length" class="resource-table-wrap" data-test="review-pending-relationships">
                <table class="cloud-table">
                  <thead>
                    <tr><th>{{ t('apm.relationship') }}</th><th>{{ t('apm.relationType') }}</th><th>{{ t('apm.evidence') }}</th><th>{{ t('apm.actions') }}</th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="item in pendingRelationships" :key="item.id" class="pending">
                      <td>{{ item.sourceName || item.sourceResourceId }}<small>&rarr; {{ item.targetName || item.targetResourceId }}</small></td>
                      <td>{{ relationLabel(item.relationType) }}</td>
                      <td><small>{{ relationshipEvidence(item) }}</small></td>
                      <td class="relationship-actions">
                        <button v-if="props.section === 'review'" class="btn sm" data-test="explain-relationship" @click="explainRelationship(item)"><i data-lucide="circle-help"></i> {{ t('kuapps.explain.button') }}</button>
                        <button class="btn sm primary" :disabled="store.reviewingRelationshipId === item.id" @click="reviewRelationship(item, 'accept')"><i data-lucide="check"></i> {{ t('apm.accept') }}</button>
                        <button class="btn sm" :disabled="store.reviewingRelationshipId === item.id" @click="reviewRelationship(item, 'reject')"><i data-lucide="x"></i> {{ t('apm.reject') }}</button>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <template v-if="props.section === 'review'">
                <section class="review-part" data-test="review-findings">
                  <h3>{{ t('apm.review.findings') }}</h3>
                  <ApmTopologyGraph
                :application-id="store.selectedApplication?.id || ''"
                @logs-cached="store.loadLogHistory"
                    review-only
                          review-part="findings"
                    :topology="store.topology"
                    :selected-resource-id="selectedResourceId"
                    :can-analyze-cloud="canAnalyzeCloudTopology"
                    :analyzing-cloud="store.analyzingTopology"
                    :confirming-suggestions="confirmingSuggestions"
                    @confirm-dependency="confirmDependency"
                    @confirm-all-dependencies="confirmAllDependencies"
                    @analyze-cloud="analyzeCloudTopology"
                    @add-cloud-resource="addCloudResource"
                    @explain="edge => emit('explain-relationship', { sourceResourceId: edge.sourceResourceId, targetResourceId: edge.targetResourceId, sourceName: edge.source, targetName: edge.target, relationType: edge.relationType, status: 'suggested', confidence: edge.confidence, evidence: edge.evidence || [] })"
                  />
                </section>
              </template>
              <details v-if="decidedRelationships.length" class="review-history" :open="props.section !== 'review'" data-test="review-history">
                <summary>{{ t('apm.review.history', { n: decidedRelationships.length }) }}</summary>
                <div class="resource-table-wrap">
                  <table class="cloud-table">
                    <thead>
                      <tr><th>{{ t('apm.relationship') }}</th><th>{{ t('apm.relationType') }}</th><th>{{ t('apm.evidence') }}</th><th>{{ t('apm.status') }}</th><th v-if="props.section === 'review'">{{ t('apm.actions') }}</th></tr>
                    </thead>
                    <tbody>
                      <tr v-for="item in decidedRelationships" :key="item.id">
                        <td>{{ item.sourceName || item.sourceResourceId }}<small>&rarr; {{ item.targetName || item.targetResourceId }}</small></td>
                        <td>{{ relationLabel(item.relationType) }}</td>
                        <td><small>{{ relationshipEvidence(item) }}</small></td>
                        <td><span :class="['relationship-status', item.status]">{{ relationshipStatusLabel(item.status) }}</span></td>
                        <td v-if="props.section === 'review'" class="relationship-actions"><button class="btn sm" data-test="explain-relationship" @click="explainRelationship(item)"><i data-lucide="circle-help"></i> {{ t('kuapps.explain.button') }}</button></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </details>
            </template>
          </section>

          <ArchitectureResources
            v-if="activeView === 'resources' && !props.section"
            :graph="null"
            :registry="store.registry"
            :fallback-resources="store.topology.resources"
            :loading="store.registryLoading"
            @refresh="refreshRegistry"
          >
            <template #actions="{ resource }">
              <button v-if="resource.type === 'lambda'" class="btn sm" @click="$emit('open-lambda-logs', resource.name)"><i data-lucide="file-search"></i> {{ t('apm.openLogs') }}</button>
              <button v-else-if="kubernetesLogResource(resource)" class="btn sm" @click="$emit('open-kubernetes-logs', resource)"><i data-lucide="scroll-text"></i> {{ t('apm.openLogs') }}</button>
            </template>
          </ArchitectureResources>
        </template>
      </main>
    </div>

    <ApmSetupModal
      :show="setupOpen"
      :provider="provider"
      :profile-id="profileId"
      :platform-resources="platformResources"
      :lambdas="lambdas"
      :load-balancers="loadBalancers"
      :ecs-services="ecsServices"
      :event-bridge-rules="eventBridgeRules"
      :step-functions="stepFunctions"
      :load-inventory="loadInventory"
      @close="setupOpen = false"
      @created="onCreated"
    />

    <BaseModal :show="editApplicationOpen" @close="editApplicationOpen = false">
      <template #title><i data-lucide="pencil"></i> {{ t('apm.editApplication') }}</template>
      <form class="application-editor" @submit.prevent="saveApplication">
        <label>{{ t('apm.name') }}<input v-model.trim="applicationForm.name" class="ctrl-input" required /></label>
        <label>{{ t('apm.environment') }}<input v-model.trim="applicationForm.environment" class="ctrl-input" /></label>
        <label>{{ t('apm.team') }}<input v-model.trim="applicationForm.team" class="ctrl-input" /></label>
        <label class="application-polling"><input v-model="applicationForm.pollingEnabled" type="checkbox" /> {{ t('apm.polling') }}</label>
        <p v-if="applicationCloudWatchEstimate.metricsPerCollection" data-test="cloudwatch-cost-estimate">
          {{ t('apm.cloudWatchMonthlyEstimate', {
            metrics: formatNumber(applicationCloudWatchEstimate.metricsPerCollection),
            requests: formatNumber(applicationCloudWatchEstimate.requestsPerMonth),
            usd: formatNumber(applicationCloudWatchEstimate.monthlyUsd, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          }) }}
        </p>
        <label v-if="applicationForm.pollingEnabled && applicationCloudWatchEstimate.monthlyUsd > 0" class="cost-ack">
          <input v-model="applicationCostAcknowledged" type="checkbox" /> {{ t('apm.costConsent') }}
        </label>
        <div v-if="applicationError" class="alert-error">{{ applicationError }}</div>
      </form>
      <template #footer>
        <button class="btn" @click="editApplicationOpen = false">{{ t('action.cancel') }}</button>
        <button class="btn primary" :disabled="savingApplication || !applicationForm.name || (applicationForm.pollingEnabled && applicationCloudWatchEstimate.monthlyUsd > 0 && !applicationCostAcknowledged)" @click="saveApplication">
          <i :data-lucide="savingApplication ? 'loader-2' : 'check'"></i>
          {{ savingApplication ? t('apm.savingApplication') : t('action.save') }}
        </button>
      </template>
    </BaseModal>

    <BaseModal :show="deleteApplicationOpen" @close="deleteApplicationOpen = false">
      <template #title><i data-lucide="trash-2"></i> {{ t('apm.deleteApplication') }}</template>
      <div class="delete-application-copy">
        <p>{{ t('apm.deleteApplicationDescription', { name: store.selectedApplication?.name || '' }) }}</p>
        <small>{{ t('apm.deleteApplicationWarning') }}</small>
      </div>
      <template #footer>
        <button class="btn" @click="deleteApplicationOpen = false">{{ t('action.cancel') }}</button>
        <button class="btn danger" :disabled="deletingApplication" @click="deleteApplication">
          <i :data-lucide="deletingApplication ? 'loader-2' : 'trash-2'"></i>
          {{ deletingApplication ? t('apm.deletingApplication') : t('action.delete') }}
        </button>
      </template>
    </BaseModal>

    <BaseModal :show="confirmCollect" @close="confirmCollect = false">
      <template #title><i data-lucide="cloud-download"></i> {{ t('apm.collectTitle') }}</template>
      <div class="collect-confirm">
        <p>{{ collectionDescription }}</p>
        <dl>
          <template v-if="hasLambdaResources">
            <div><dt>{{ t('apm.lambdaFunctions') }}</dt><dd>{{ store.forecast?.lambdaCount || 0 }}</dd></div>
            <div><dt>{{ t('apm.maximumRequestsNow') }}</dt><dd>{{ (store.forecast?.lambdaCount || 0) * 2 }}</dd></div>
            <div><dt>{{ t('apm.monthlyUsage') }}</dt><dd>{{ usageLabel }}</dd></div>
          </template>
          <div v-for="entry in collectedKubernetesBreakdown" :key="entry.key">
            <dt>{{ entry.label }}</dt><dd>{{ entry.resourceCount }}</dd>
          </div>
        </dl>
        <p v-if="hasLambdaResources || hasCloudWatchResources" class="collect-warning">{{ t('apm.readWarning') }}</p>
        <p v-else-if="hasKubernetesResources" class="collect-warning">{{ t('apm.kubernetesReadWarning') }}</p>
      </div>
      <template #footer>
        <button class="btn" @click="confirmCollect = false">{{ t('action.cancel') }}</button>
        <button class="btn primary" @click="collectNow"><i data-lucide="cloud-download"></i> {{ t('apm.confirmCollection') }}</button>
      </template>
    </BaseModal>

    <BaseModal :show="thresholdsOpen" @close="thresholdsOpen = false">
      <template #title><i data-lucide="sliders-horizontal"></i> {{ t('apm.thresholdsTitle') }}</template>
      <form class="threshold-editor" @submit.prevent="saveThresholds">
        <p>{{ t('apm.thresholdsDescription') }}</p>
        <label v-for="threshold in thresholdDefinitions" :key="threshold.key" class="threshold-field">
          <span class="threshold-toggle">
            <input v-model="thresholdEnabled[threshold.key]" type="checkbox" />
            <strong>{{ threshold.label }}</strong>
          </span>
          <input
            v-model.number="thresholdValues[threshold.key]"
            class="ctrl-input"
            type="number"
            :name="threshold.key"
            :min="threshold.min"
            :max="threshold.max"
            :step="threshold.step"
            :disabled="!thresholdEnabled[threshold.key]"
          />
          <small>{{ threshold.description }}</small>
        </label>
        <div v-if="thresholdError" class="alert-error">{{ thresholdError }}</div>
      </form>
      <template #footer>
        <button class="btn" @click="thresholdsOpen = false">{{ t('action.cancel') }}</button>
        <button class="btn primary" :disabled="savingThresholds" @click="saveThresholds">
          <i :data-lucide="savingThresholds ? 'loader-2' : 'check'"></i>
          {{ savingThresholds ? t('apm.savingThresholds') : t('apm.saveThresholds') }}
        </button>
      </template>
    </BaseModal>

    <BaseModal :show="architectureLinkOpen" @close="architectureLinkOpen = false">
      <template #title><i data-lucide="network"></i> {{ t('apmv.architecture') }}</template>
      <div class="architecture-link-editor">
      <template v-if="store.architectureLink?.linked">
          <div v-for="project in linkedArchitectureProjects" :key="project.id" class="architecture-linked-project">
            <span><strong>{{ project.name }}</strong><small>{{ project.description || t('apmv.defaultArchitectureDescription') }}</small></span>
            <button class="btn sm danger" :disabled="store.linkingArchitecture" @click="unlinkArchitectureProject(project.id)">
              <i data-lucide="unlink"></i> {{ t('apmv.unlink') }}
            </button>
          </div>
          <small>{{ t('apmv.matchedResources', { matched: store.architectureLink.resources.matched.length, unmatched: store.architectureLink.resources.unmatched.length }) }}</small>
          <small v-if="store.architectureLink.resources.duplicateIdentityWarnings.length" class="architecture-link-warning">
            {{ t('apmv.duplicateWarnings', { n: store.architectureLink.resources.duplicateIdentityWarnings.length }) }}
          </small>
          <button class="btn sm" :disabled="store.reconcilingRegistry" @click="reconcileSharedRegistry">
            <i :data-lucide="store.reconcilingRegistry ? 'loader-2' : 'git-merge'"></i>
            {{ store.reconcilingRegistry ? t('apmv.reconcilingRegistry') : t('apmv.reconcileRegistry') }}
          </button>
          <small v-if="store.registry">
            {{ t('apmv.sharedCounts', { resources: store.registry.resources.length, relationships: store.registry.relationships.length }) }}
          </small>
          <label>{{ t('apmv.newArchitecture') }}
            <input v-model.trim="newArchitectureName" class="ctrl-input" :placeholder="t('apmv.newArchitecturePlaceholder')" />
          </label>
          <button class="btn sm primary" :disabled="store.linkingArchitecture" @click="createArchitectureProjectLink">
            <i data-lucide="plus"></i> {{ t('apmv.createAnother') }}
          </button>
        </template>
        <template v-else>
          <button class="btn sm primary" :disabled="store.linkingArchitecture" @click="createArchitectureProjectLink">
            <i data-lucide="plus"></i> {{ t('apmv.createView') }}
          </button>
          <label>{{ t('apmv.existingProject') }}
            <select v-model="architectureProjectId" class="ctrl-input">
              <option value="">{{ t('apmv.selectProject') }}</option>
              <option v-for="project in store.architectureProjects" :key="project.id" :value="project.id">{{ project.name }}</option>
            </select>
          </label>
        </template>
      </div>
      <template #footer>
        <button class="btn" @click="architectureLinkOpen = false">{{ t('action.cancel') }}</button>
        <button v-if="!store.architectureLink?.linked" class="btn primary" :disabled="store.linkingArchitecture || !architectureProjectId" @click="linkArchitectureProject">
          <i data-lucide="link"></i> {{ t('apmv.linkProject') }}
        </button>
      </template>
    </BaseModal>

    <BaseModal :show="kubernetesPreviewOpen" @close="kubernetesPreviewOpen = false">
      <template #title><i data-lucide="boxes"></i> {{ t('apmv.topologyPreview') }}</template>
      <div class="kubernetes-preview">
        <template v-if="!store.kubernetesPreview">
          <label>{{ t('apmv.cluster') }}
            <select v-model="kubernetesContextId" class="ctrl-input" :disabled="store.loadingKubernetesContexts || store.previewingKubernetes">
              <option value="">{{ t('apmv.selectCluster') }}</option>
              <option v-for="context in store.kubernetesContexts" :key="context.id" :value="context.id">{{ context.name }}</option>
            </select>
          </label>
          <small v-if="store.loadingKubernetesContexts">{{ t('apmv.loadingAvailableClusters') }}</small>
          <small v-else-if="!store.kubernetesContexts.length">{{ t('apmv.noClusters') }}</small>
          <small v-else>{{ t('apmv.selectClusterHint') }}</small>
        </template>
        <template v-else>
        <div class="kubernetes-preview-stats">
          <span><strong>{{ store.kubernetesPreview?.nodes.length || 0 }}</strong> {{ t('apmv.resources') }}</span>
          <span><strong>{{ store.kubernetesPreview?.relationships.length || 0 }}</strong> {{ t('apmv.relationships') }}</span>
          <span><strong>{{ store.kubernetesPreview?.health.filter(item => item.status === 'degraded').length || 0 }}</strong> {{ t('apmv.degradedContexts') }}</span>
        </div>
        <div v-for="capability in store.kubernetesPreview?.capabilities || []" :key="capability.context" class="kubernetes-preview-context">
          <strong>{{ capability.context }}</strong>
          <small>{{ capability.stableIdentity ? t('apmv.uidIdentity') : t('apmv.noStableIdentity') }} · {{ capability.relationshipEvidence ? t('apmv.relationshipEvidence') : t('apmv.limitedRelationships') }} · {{ capability.events ? t('apmv.events') : t('apmv.eventsUnavailable') }}</small>
        </div>
        <div v-if="store.kubernetesPreview?.failures.length" class="architecture-link-warning">
          {{ t('apmv.unreachable', { contexts: store.kubernetesPreview.failures.map(item => item.context).join(', ') }) }}
        </div>
        </template>
      </div>
      <template #footer>
        <button class="btn" @click="kubernetesPreviewOpen = false">{{ t('action.cancel') }}</button>
        <button v-if="!store.kubernetesPreview" class="btn primary" :disabled="!kubernetesContextId || store.previewingKubernetes" @click="previewKubernetesTopology">
          <i :data-lucide="store.previewingKubernetes ? 'loader-2' : 'scan-search'"></i>
          {{ store.previewingKubernetes ? t('apmv.loadingWorkloads') : t('apmv.loadPreview') }}
        </button>
      </template>
    </BaseModal>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import BaseModal from '../../BaseModal.vue'
import CloudMetricChart from '../CloudMetricChart.vue'
import { useApmStore } from '../../../stores/useApmStore'
import { useCoordinatorActivity } from '../../../composables/useCoordinatorActivity'
import { formatNumber, useI18n } from '../../../composables/useI18n'
import ApmSetupModal from './ApmSetupModal.vue'
import ApmTopologyGraph from './ApmTopologyGraph.vue'
import ApmProcessTrace from './ApmProcessTrace.vue'
import ApmDistributedTrace from './ApmDistributedTrace.vue'
import ArchitectureResources from '../../architecture/ArchitectureResources.vue'
import ApmApplicationLogs from './ApmApplicationLogs.vue'
import ApmProviderMetrics from './ApmProviderMetrics.vue'
import { apmResourceLabel, apmResourceLocation } from './resourcePresentation'
import { buildResourceMetricSections, estimateCloudWatchMonthlyCost, seriesKey } from './metricCatalog'

const props = defineProps({
  provider: { type: String, default: 'aws' },
  profileId: { type: String, default: '' },
  // KUApps → Signals shows logs per resource and has its own Collect now (KUAppSignals.vue).
  hideLogs: { type: Boolean, default: false },
  hideCollect: { type: Boolean, default: false },
  // A range set by the page (KUApps → Signals): its own range controls are hidden.
  range: { type: String, default: '' },
  applicationId: { type: String, default: '' },
  hideApplicationList: { type: Boolean, default: false },
  overviewOnly: { type: Boolean, default: false },
  // KUApps renders one part of this view per workspace tab: 'review' (structure analysis,
  // suggestions and relationship decisions) or 'signals' (metrics, logs and traces).
  section: { type: String, default: '', validator: value => ['', 'review', 'signals'].includes(value) },
  focusResource: { type: Object, default: null },
  platformResources: { type: Array, default: () => [] },
  lambdas: { type: Array, default: () => [] },
  loadBalancers: { type: Array, default: () => [] },
  ecsServices: { type: Array, default: () => [] },
  eventBridgeRules: { type: Array, default: () => [] },
  stepFunctions: { type: Array, default: () => [] },
  loadInventory: { type: Function, default: null },
})
const emit = defineEmits(['open-lambda-logs', 'open-kubernetes-logs', 'open-architecture', 'application-context', 'explain-relationship'])
const store = useApmStore()
const { activity } = useCoordinatorActivity(() => (props.section === 'review' ? store.selectedApplicationId : null))
const { t } = useI18n()
const ranges = ['6h', '24h', '7d', '30d', '90d']
const setupOpen = ref(false)
const editApplicationOpen = ref(false)
const deleteApplicationOpen = ref(false)
const savingApplication = ref(false)
const deletingApplication = ref(false)
const applicationError = ref('')
const applicationForm = reactive({ name: '', environment: '', team: '', pollingEnabled: false })
const applicationCostAcknowledged = ref(false)
const confirmCollect = ref(false)
const thresholdsOpen = ref(false)
const architectureLinkOpen = ref(false)
const architectureProjectId = ref('')
const newArchitectureName = ref('')
const kubernetesPreviewOpen = ref(false)
const kubernetesContextId = ref('')
const savingThresholds = ref(false)
const thresholdError = ref('')
const thresholdValues = reactive({ errorRatePercent: 5, durationMs: 1000, elb5xxRatePercent: 5, elbLatencyP95Ms: 1000, cloudRun5xxRatePercent: 5, cloudRunLatencyP95Ms: 1000, readyPodsPercent: 100, restartDelta: 1, recurringSignatureGrowthPercent: 100 })
const thresholdEnabled = reactive({ errorRatePercent: true, durationMs: true, elb5xxRatePercent: true, elbLatencyP95Ms: true, cloudRun5xxRatePercent: true, cloudRunLatencyP95Ms: true, readyPodsPercent: true, restartDelta: true, recurringSignatureGrowthPercent: true })
const activeView = ref('overview')
const selectedResourceId = ref('')
const confirmingSuggestions = ref(false)
const mainEl = ref(null)
const thresholdDefinitions = computed(() => [
  { key: 'errorRatePercent', label: t('apm.threshold.errorRate'), description: t('apm.threshold.errorRateHint'), min: 0, max: 100, step: 0.1 },
  { key: 'durationMs', label: t('apm.threshold.duration'), description: t('apm.threshold.durationHint'), min: 0, step: 1 },
  { key: 'elb5xxRatePercent', label: t('apm.threshold.elb5xx'), description: t('apm.threshold.elb5xxHint'), min: 0, max: 100, step: 0.1 },
  { key: 'elbLatencyP95Ms', label: t('apm.threshold.elbLatency'), description: t('apm.threshold.elbLatencyHint'), min: 0, step: 1 },
  { key: 'cloudRun5xxRatePercent', label: t('apm.threshold.cloudRun5xx'), description: t('apm.threshold.cloudRun5xxHint'), min: 0, max: 100, step: 0.1 },
  { key: 'cloudRunLatencyP95Ms', label: t('apm.threshold.cloudRunLatency'), description: t('apm.threshold.cloudRunLatencyHint'), min: 0, step: 1 },
  { key: 'readyPodsPercent', label: t('apm.threshold.readyPods'), description: t('apm.threshold.readyPodsHint'), min: 0, max: 100, step: 0.1 },
  { key: 'restartDelta', label: t('apm.threshold.restarts'), description: t('apm.threshold.restartsHint'), min: 0, step: 1 },
  { key: 'recurringSignatureGrowthPercent', label: t('apm.threshold.signatureGrowth'), description: t('apm.threshold.signatureGrowthHint'), min: 0, max: 1000, step: 1 },
])

const metrics = computed(() => Object.fromEntries((store.overview?.metrics || []).map(metric => [metric.metricName, metric])))
const logErrorRatePoints = computed(() => (store.logHistory?.points || []).map(point => ({ t: point.t, v: point.partial ? null : point.errorRatePercent })))
const logWarningRatePoints = computed(() => (store.logHistory?.points || []).map(point => ({ t: point.t, v: point.partial ? null : point.warningRatePercent })))
const logHistoryFreshness = computed(() => {
  const syncedAt = store.logHistory?.coverage?.lastSyncAt
  if (!syncedAt) return t('apm.logs.neverSynced')
  const minutes = Math.max(0, Math.round((Date.now() - syncedAt) / 60_000))
  if (minutes < 60) return t('apm.logs.minutesAgo', { n: minutes })
  const hours = Math.round(minutes / 60)
  return hours < 48 ? t('apm.logs.hoursAgo', { n: hours }) : t('apm.logs.daysAgo', { n: Math.round(hours / 24) })
})
const applicationResources = computed(() => store.topology.resources || [])
const applicationCloudWatchEstimate = computed(() => estimateCloudWatchMonthlyCost(applicationResources.value))
const focusNode = computed(() => props.focusResource?.node || null)
const focusedResource = computed(() => {
  const node = focusNode.value
  if (!node) return null
  const canonical = store.registry?.resources?.find(resource => resource.id === node.registryResourceId)
  const identifiers = [node.arn, node.nativeId, node.discoveryKey, canonical?.nativeIdentifier].filter(Boolean)
  const matchesIdentifier = resource => identifiers.some(identifier => [resource.id, resource.arn, resource.key].includes(identifier))
  const matchesType = resource => node.provider === 'kubernetes'
    ? resource.type === 'kubernetes' && (!node.kind || resource.kind === node.kind)
    : resource.type === node.resourceType
  return applicationResources.value.find(resource => matchesIdentifier(resource) && matchesType(resource))
    || applicationResources.value.find(resource => resource.name === node.name && matchesType(resource))
    || null
})
const visibleResources = computed(() => focusedResource.value ? [focusedResource.value] : applicationResources.value)
const hasLambdaResources = computed(() => applicationResources.value.some(resource => resource.type === 'lambda'))
const hasKubernetesResources = computed(() => applicationResources.value.some(resource => resource.type === 'kubernetes'))
// These are read from CloudWatch, which bills per request, so the confirmation must say so.
const hasCloudWatchResources = computed(() => applicationResources.value.some(resource => ['ec2', 's3', 'elb'].includes(resource.type)))
const hasTraceResources = computed(() => props.provider === 'aws' && applicationResources.value.some(resource => resource.type === 'stepfunctions'))
const hasArchitectureTraceLink = computed(() => !!(store.selectedApplication?.architectureProjectIds?.length || store.selectedApplication?.architectureProjectId))
const canAnalyzeCloudTopology = computed(() => props.provider === 'aws' && applicationResources.value.some(resource =>
  resource.provider === 'aws' && ['lambda', 'stepfunctions', 'sqs', 'eventbridge', 'ecs'].includes(resource.type)))
const chartDefinitions = computed(() => metricSections.value.flatMap(section => section.charts))
const collectionDescription = computed(() => [
  hasLambdaResources.value ? t('apm.collectDescriptionAws') : '',
  hasCloudWatchResources.value ? t('apm.collectDescriptionCloudWatch') : '',
  hasKubernetesResources.value ? t('apm.collectDescriptionKubernetes') : '',
].filter(Boolean).join(' ') || t('apm.collectDescription'))
const qualityPartial = computed(() => (store.overview?.metrics || []).some(metric => metric.quality === 'partial'))
const latestRunLabel = computed(() => {
  const run = store.overview?.latestRun
  if (!run) return t('apm.notCollected')
  const timestamp = run.finishedAt || run.startedAt
  return `${t(`apm.status.${run.status}`)} / ${new Date(timestamp).toLocaleString()}`
})
const runStatusClass = computed(() => {
  const status = store.overview?.latestRun?.status
  return status === 'completed' ? 'ok' : status === 'failed' || status === 'budget_exhausted' ? 'error' : status ? 'warn' : ''
})
const latestRunIssue = computed(() => {
  const run = store.overview?.latestRun
  if (run?.status === 'budget_exhausted') return t('apm.error.budget_exhausted')
  if (run?.errorCode === 'metrics_api_unavailable') return t('apm.error.metrics_api_unavailable')
  if (run?.errorCode === 'credentials_expired') return t('apm.error.credentials_expired')
  // Applications without provider: a resource whose account has no verified profile, or no region (#166).
  if (run?.errorCode === 'scope_unbound' || run?.errorCode === 'scope_region_unknown') return t(`apm.error.${run.errorCode}`)
  if (run?.errorCode) return t('apm.error.collection_failed')
  return ''
})
const kubernetesUsageUnavailable = computed(() => hasKubernetesResources.value && !hasLambdaResources.value &&
  store.overview?.latestRun?.errorCode === 'metrics_api_unavailable')
const usageLabel = computed(() => {
  const total = store.usage?.total || 0
  const limit = store.usage?.limit || 100000
  return t('apm.awsReads', { total: formatNumber(total), limit: formatNumber(limit) })
})
const healthLabel = computed(() => {
  const health = store.overview?.health
  if (health?.status === 'degraded') return t('apm.healthDegraded', { count: health.signals.length })
  if (health?.status === 'healthy') return t('apm.healthHealthy')
  return t('apm.healthUnknown')
})

const metricSections = computed(() => buildResourceMetricSections({
  resources: visibleResources.value,
  metricsByResourceType: store.overview?.metricsByResourceType || [],
}))
const linkedArchitectureProjects = computed(() => store.architectureLink?.projects?.length
  ? store.architectureLink.projects
  : store.architectureLink?.project ? [store.architectureLink.project] : [])
const hasArchitectureLink = computed(() => Boolean(
  store.selectedApplication?.architectureProjectIds?.length || store.selectedApplication?.architectureProjectId,
))
const collectedSections = computed(() => metricSections.value.filter(section => section.collectsMetrics))
const topologyOnlySections = computed(() => metricSections.value.filter(section => !section.collectsMetrics))

const registryRelationships = computed(() => store.registry?.relationships || [])
const pendingRelationships = computed(() => registryRelationships.value.filter(item => item.divergent))
// Pending ones first: this view exists to clear them, not to browse the confirmed ones.
const decidedRelationships = computed(() => registryRelationships.value.filter(item => !item.divergent))
const reviewableRelationships = computed(() => [...pendingRelationships.value, ...decidedRelationships.value])
// What waits for a decision in Review: suggested dependencies, referenced resources to add and
// relationships to accept or reject.
const pendingDecisionCount = computed(() => pendingRelationships.value.length
  + (store.topology?.analysis?.suggestions?.length || 0)
  + (store.topology?.analysis?.cloudScan?.unresolvedReferences?.length || 0))

function explainRelationship(item) {
  emit('explain-relationship', { sourceResourceId: item.sourceResourceId, targetResourceId: item.targetResourceId, sourceName: item.sourceName, targetName: item.targetName, relationType: item.relationType, status: item.status, confidence: item.confidence, evidence: item.evidence || [] })
}

// Internal ids read as words; an unknown one keeps its id without underscores.
function wordsFor(prefix, value) {
  const key = `${prefix}.${value}`
  const label = t(key)
  return label === key ? String(value || '').replace(/_/g, ' ') : label
}
const relationLabel = type => wordsFor('kuapps.relation', type || 'depends_on')

function relationshipEvidence(item) {
  const types = [...new Set((item.evidence || []).map(entry => entry.type || entry.kind).filter(Boolean))]
  return types.map(type => wordsFor('kuapps.evidenceType', type)).join(', ') || '-'
}

// A status the UI does not know yet must read as itself, never as a raw translation key.
function relationshipStatusLabel(status) {
  const key = `apm.relationshipStatus.${status}`
  const label = t(key)
  return label === key ? status : label
}

async function reviewRelationship(item, decision) {
  await store.reviewRegistryRelationship(item.id, decision)
}

async function openRegistryResources() {
  activeView.value = 'resources'
  await store.loadRegistrySyncStatus()
  renderIcons()
}

async function refreshRegistry() {
  await store.loadRegistrySyncStatus()
}
// What a collection will actually read, so the confirmation is not just about Lambda.
const collectedKubernetesBreakdown = computed(() => buildResourceMetricSections({
  resources: applicationResources.value.filter(resource => resource.type === 'kubernetes' && resource.enabled !== false),
}).filter(section => section.collectsMetrics))

function kpiDetail(item) {
  if (!item.detailKey) return ''
  return item.detailValue == null
    ? t(item.detailKey)
    : t(item.detailKey, { count: formatNumber(item.detailValue) })
}

async function loadCharts() {
  // The KUApps Review section shows no charts: loading their series there is wasted work (#326).
  if (!store.selectedApplicationId || props.section === 'review') return
  const resourceId = focusedResource.value?.id || ''
  await Promise.all([...chartDefinitions.value.map(chart => store.loadSeries(chart.metric, {
    resourceId,
    resourceType: chart.resourceType,
    kind: chart.kind,
    key: seriesKey(chart),
  })), store.loadLogHistory()])
}

function kubernetesLogResource(resource) {
  return resource.type === 'kubernetes' && ['Deployment', 'StatefulSet', 'DaemonSet', 'Pod'].includes(resource.kind)
}

function emitApplicationContext() {
  if (!store.selectedApplication) return
  if (props.applicationId && store.selectedApplication.id !== props.applicationId) return
  emit('application-context', {
    ...store.selectedApplication,
    provider: props.provider,
    profileId: props.profileId,
  })
}

async function refreshLocal() {
  await store.refreshLocal()
  emitApplicationContext()
  await loadCharts()
  renderIcons()
}

async function chooseApplication(applicationId) {
  await store.selectApplication(applicationId)
  if (store.selectedApplication) {
    emit('application-context', {
      ...store.selectedApplication,
      provider: props.provider,
      profileId: props.profileId,
    })
  }
  await loadCharts()
  selectedResourceId.value = ''
  mainEl.value?.scrollTo({ top: 0 })
  renderIcons()
}

const chartsWithData = section => section.charts.filter(chart => (store.series[seriesKey(chart)] || []).length)
const emptyCharts = section => section.charts.filter(chart => !(store.series[seriesKey(chart)] || []).length)

// KUApps → Signals drives the range with its own bar: one time range on the page (#239).
watch(() => props.range, (value, previous) => {
  if (!value) return
  if (previous === undefined) store.range = value
  else setRange(value)
}, { immediate: true })

async function setRange(value) {
  if (store.range === value) return
  store.range = value
  await store.loadSelectedApplication()
  await loadCharts()
}

async function collectNow() {
  confirmCollect.value = false
  await store.collectNow()
  await loadCharts()
}

function openEditApplication() {
  const application = store.selectedApplication
  if (!application) return
  Object.assign(applicationForm, {
    name: application.name,
    environment: application.environment || '',
    team: application.team || '',
    pollingEnabled: !!application.pollingEnabled,
  })
  applicationError.value = ''
  applicationCostAcknowledged.value = false
  editApplicationOpen.value = true
}

async function saveApplication() {
  if (!store.selectedApplicationId || !applicationForm.name || savingApplication.value) return
  if (applicationForm.pollingEnabled && applicationCloudWatchEstimate.value.monthlyUsd > 0 && !applicationCostAcknowledged.value) return
  savingApplication.value = true
  applicationError.value = ''
  try {
    await store.updateApplication(store.selectedApplicationId, { ...applicationForm })
    await store.loadSelectedApplication()
    editApplicationOpen.value = false
  } catch (requestError) {
    applicationError.value = requestError.message
  } finally {
    savingApplication.value = false
  }
}

async function deleteApplication() {
  const applicationId = store.selectedApplicationId
  if (!applicationId || deletingApplication.value) return
  deletingApplication.value = true
  try {
    await store.deleteApplication(applicationId)
    deleteApplicationOpen.value = false
    await loadCharts()
  } finally {
    deletingApplication.value = false
  }
}

function openThresholds() {
  const current = store.selectedApplication?.thresholds || {}
  for (const threshold of thresholdDefinitions.value) {
    const value = current[threshold.key]
    thresholdEnabled[threshold.key] = value !== null
    if (value !== null && value !== undefined) thresholdValues[threshold.key] = value
  }
  thresholdError.value = ''
  thresholdsOpen.value = true
}

async function openArchitectureLink() {
  if (hasArchitectureLink.value) {
    emit('open-architecture', {
      applicationId: store.selectedApplication.id,
      projectId: store.selectedApplication.architectureProjectIds?.[0] || store.selectedApplication.architectureProjectId,
      provider: props.provider,
      profileId: props.profileId,
      application: store.selectedApplication,
    })
    return
  }
  architectureProjectId.value = ''
  await Promise.all([store.loadArchitectureLink(), store.loadArchitectureProjects()])
  architectureLinkOpen.value = true
  renderIcons()
}

async function linkArchitectureProject() {
  const link = await store.linkArchitectureProject(architectureProjectId.value)
  if (link) architectureProjectId.value = ''
  renderIcons()
}

async function createArchitectureProjectLink() {
  await store.createArchitectureProjectLink(newArchitectureName.value)
  newArchitectureName.value = ''
  renderIcons()
}

async function unlinkArchitectureProject(projectId) {
  await store.unlinkArchitectureProject(projectId)
  renderIcons()
}

async function reconcileSharedRegistry() {
  await store.reconcileSharedRegistry()
  renderIcons()
}

async function openKubernetesPreview() {
  if (store.kubernetesPreview?.applicationId === store.selectedApplicationId) {
    kubernetesContextId.value = store.kubernetesPreview.sources[0]?.context || ''
    kubernetesPreviewOpen.value = true
    renderIcons()
    return
  }
  kubernetesContextId.value = ''
  store.kubernetesPreview = null
  kubernetesPreviewOpen.value = true
  await store.loadApplicationKubernetesContexts()
  renderIcons()
}

async function previewKubernetesTopology() {
  const preview = await store.previewKubernetesDiscovery({ contexts: [kubernetesContextId.value] })
  if (preview) kubernetesContextId.value = preview.sources[0]?.context || kubernetesContextId.value
  renderIcons()
}

async function saveThresholds() {
  if (!store.selectedApplicationId || savingThresholds.value) return
  const payload = {}
  for (const threshold of thresholdDefinitions.value) {
    if (!thresholdEnabled[threshold.key]) {
      payload[threshold.key] = null
      continue
    }
    const value = Number(thresholdValues[threshold.key])
    if (!Number.isFinite(value) || value < threshold.min || (threshold.max !== undefined && value > threshold.max)) {
      thresholdError.value = t('apm.thresholdInvalid', { threshold: threshold.label })
      return
    }
    payload[threshold.key] = value
  }
  savingThresholds.value = true
  thresholdError.value = ''
  try {
    await store.updateThresholds(store.selectedApplicationId, payload)
    await store.loadSelectedApplication()
    thresholdsOpen.value = false
  } catch (requestError) {
    thresholdError.value = requestError.message
  } finally {
    savingThresholds.value = false
  }
}

async function onCreated() {
  await store.refreshLocal()
  await loadCharts()
}

function selectResource(resource) {
  selectedResourceId.value = resource?.id || ''
}

async function confirmDependency(dependency) {
  if (!store.selectedApplicationId) return
  // The reload reuses the last cloud analysis without querying AWS (#328).
  await store.confirmDependency(store.selectedApplicationId, dependency)
  renderIcons()
}

async function confirmAllDependencies(dependencies) {
  if (!store.selectedApplicationId || !dependencies.length) return
  confirmingSuggestions.value = true
  try {
    await store.confirmDependencies(store.selectedApplicationId, dependencies)
    renderIcons()
  } finally {
    confirmingSuggestions.value = false
  }
}

async function analyzeCloudTopology() {
  if (!store.selectedApplicationId) return
  await store.analyzeCloudTopology(store.selectedApplicationId, { refresh: true })
  renderIcons()
}

async function addCloudResource(reference) {
  if (!store.selectedApplicationId || !reference?.candidate) return
  // The write reloads the application; the topology then shows the cloud analysis as out of
  // date, and it runs again only on request (#328).
  await store.addResource(store.selectedApplicationId, { provider: 'aws', ...reference.candidate }, { reload: true })
  renderIcons()
}

async function traceProcess(query, includeData) {
  if (!store.selectedApplicationId) return
  await store.traceProcess(store.selectedApplicationId, query, { includeData })
  renderIcons()
}

function renderIcons() {
  nextTick(() => createIcons({ icons }))
}

async function applyResourceFocus() {
  const focus = props.focusResource
  if (!focus) {
    selectedResourceId.value = ''
    return
  }

  selectedResourceId.value = focusedResource.value?.id || ''

  if (!props.overviewOnly && focus.view === 'traces' && hasTraceResources.value) {
    activeView.value = 'traces'
  }

  store.series = {}
  if (activeView.value === 'traces' && focusNode.value?.arn) {
    await traceProcess(focusNode.value.arn, false)
  } else if (focusedResource.value) {
    await loadCharts()
  }
  renderIcons()
}

watch(() => props.profileId, async profileId => {
  store.setActiveProfile(profileId, props.provider)
  if (profileId) {
    // Selected before the first load, which keeps it when it exists: the application loads once,
    // not once for the list and again when it is chosen (#326).
    if (props.applicationId) store.selectedApplicationId = props.applicationId
    await refreshLocal()
    if (props.applicationId && store.selectedApplicationId !== props.applicationId
      && store.applications.some(application => application.id === props.applicationId)) {
      await chooseApplication(props.applicationId)
    }
  }
}, { immediate: true })
watch(() => props.provider, async provider => {
  store.setActiveProfile(props.profileId, provider)
  if (props.profileId) await refreshLocal()
})
watch(activeView, (next, previous) => {
  if (next !== previous) mainEl.value?.scrollTo?.({ top: 0 })
})
watch([
  () => props.focusResource,
  () => applicationResources.value.map(resource => resource.id).join('|'),
], applyResourceFocus, { immediate: true, deep: true })
// Chart definitions now depend on which resource types the application actually has,
// so they can resolve after loadCharts() already ran; reload whenever the set changes.
watch(() => chartDefinitions.value.map(seriesKey).join('|'), (keys, previous) => {
  if (keys && keys !== previous) loadCharts()
})
watch([activeView, setupOpen, editApplicationOpen, deleteApplicationOpen, confirmCollect, thresholdsOpen, architectureLinkOpen, kubernetesPreviewOpen], renderIcons)
onMounted(renderIcons)
// requestCollect opens the confirmation that states what a collection reads and costs.
defineExpose({ refreshLocal, openSetup: () => { setupOpen.value = true }, requestCollect: () => { confirmCollect.value = true } })
</script>

<style scoped>
.apm-view { height: 100%; min-height: 0; display: flex; flex-direction: column; background: var(--bg); color: var(--text); }
.apm-resource-focus { display: flex; align-items: center; gap: 8px; margin: 10px 12px 0; padding: 8px 10px; border: 1px solid color-mix(in srgb, #58a6ff 45%, var(--border)); background: color-mix(in srgb, #58a6ff 10%, var(--surface)); color: #58a6ff; }
.apm-resource-focus span { display: flex; flex-direction: column; gap: 2px; }
.apm-resource-focus small { color: var(--text-dim); font-size: 10px; }
.apm-toolbar { min-height: 52px; display: flex; align-items: center; justify-content: space-between; gap: 14px; border-bottom: 1px solid var(--border); padding: 8px 12px; }
.apm-overview-toolbar { min-height: 40px; padding: 6px 12px; display: flex; align-items: center; justify-content: flex-end; gap: 10px; border-bottom: 1px solid var(--border); color: var(--text-dim); font-size: 10px; }
.apm-overview-collection { display: flex; align-items: center; gap: 8px; }
.apm-signals-bar { display: flex; align-items: center; gap: 10px; }
.apm-signals-bar .apm-view-tabs { flex: 1; margin: 0; }
.apm-title, .apm-title span { min-width: 0; display: flex; align-items: center; gap: 9px; }
.apm-title > svg { width: 21px; height: 21px; color: #3fb950; }
.apm-title span { align-items: flex-start; flex-direction: column; gap: 1px; }
.apm-title strong { font-size: 13px; }
.apm-title small { color: var(--text-dim); font-size: 9px; }
.apm-toolbar-controls { display: flex; align-items: center; gap: 7px; }
.apm-toolbar-controls select { width: 130px; }
.review-part { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
.review-activity { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; color: var(--text-dim); font-size: 12px; }
.review-activity-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); animation: review-pulse 1.4s ease-in-out infinite; }
@keyframes review-pulse { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .review-activity-dot { animation: none; } }
.review-part h3 { margin: 0; font-size: 14px; display: flex; align-items: center; gap: 6px; }
.review-count { font-size: 11px; padding: 0 7px; border-radius: 999px; background: var(--accent); color: #fff; }
.review-none { margin: 0; font-size: 13px; color: var(--text-dim); }
.review-history summary { cursor: pointer; font-size: 13px; color: var(--text-dim); margin: 6px 0; }
.apm-empty-charts { margin-top: 6px; font-size: 12px; color: var(--text-dim); }
.apm-empty-charts summary { cursor: pointer; }
.range-control, .apm-view-tabs { display: flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.range-control button, .apm-view-tabs button { border: 0; border-right: 1px solid var(--border); background: var(--surface); color: var(--text-dim); cursor: pointer; }
.range-control button { height: 27px; min-width: 35px; font-size: 9px; }
.range-control button:last-child, .apm-view-tabs button:last-child { border-right: 0; }
.range-control button.active, .apm-view-tabs button.active { background: var(--accent); color: white; }
.apm-error { margin: 8px 12px 0; }
.apm-layout { min-height: 0; flex: 1; display: grid; grid-template-columns: 214px minmax(0, 1fr); }
.apm-layout--embedded { grid-template-columns: minmax(0, 1fr); }
.application-list { min-height: 0; overflow: auto; border-right: 1px solid var(--border); background: var(--surface); padding: 8px; }
.list-heading { display: flex; justify-content: space-between; padding: 5px 4px 9px; color: var(--text-dim); font-size: 9px; text-transform: uppercase; }
.application-row, .application-empty { width: 100%; min-width: 0; border: 0; border-radius: 6px; background: transparent; color: var(--text); cursor: pointer; }
.application-row { display: grid; grid-template-columns: 30px minmax(0, 1fr) 14px; align-items: center; gap: 8px; padding: 8px 7px; text-align: left; }
.application-row:hover, .application-row.active { background: var(--bg-hover); }
.application-row.active { box-shadow: inset 2px 0 var(--accent); }
.application-mark { width: 28px; height: 28px; display: grid; place-items: center; border-radius: 6px; background: rgba(63,185,80,.13); color: #3fb950; font-size: 9px; font-weight: 700; }
.application-copy { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.application-copy strong, .application-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.application-copy strong { font-size: 11px; }
.application-editor { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.application-editor label { display: flex; flex-direction: column; gap: 5px; color: var(--text-dim); font-size: 10px; }
.application-editor .application-polling { grid-column: 1 / -1; flex-direction: row; align-items: center; }
.application-editor .alert-error { grid-column: 1 / -1; }
.delete-application-copy p { margin: 0 0 8px; }
.delete-application-copy small { color: var(--text-dim); }
.application-copy small { color: var(--text-dim); font-size: 9px; }
.application-row > svg { width: 13px; color: #3fb950; }
.application-empty { display: flex; flex-direction: column; align-items: center; gap: 7px; color: var(--text-dim); font-size: 10px; padding: 28px 8px; }
.application-empty svg { width: 17px; }
.apm-main { min-width: 0; min-height: 0; overflow: auto; padding: 14px; }
.application-header { display: flex; align-items: center; justify-content: space-between; gap: 14px; }
.architecture-linked-project { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px; border: 1px solid var(--border); border-radius: 5px; background: var(--surface); }
.architecture-linked-project > span { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.architecture-linked-project small { color: var(--text-dim); }
.application-header h2 { margin: 2px 0; font-size: 20px; letter-spacing: 0; }
.application-header > div > span { color: var(--text-dim); font-size: 10px; }
.application-kicker { color: #3fb950; font-size: 9px; text-transform: uppercase; }
.application-actions { display: flex; align-items: center; gap: 8px; }
.collection-state { max-width: 250px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-dim); font-size: 9px; }
.collection-state.ok { color: #3fb950; }.collection-state.warn { color: #d29922; }.collection-state.error { color: #f85149; }
.apm-status-strip { margin: 12px 0; display: flex; align-items: center; gap: 16px; min-height: 30px; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); color: var(--text-dim); font-size: 9px; }
.apm-status-strip span { display: flex; align-items: center; gap: 5px; }
.apm-status-strip svg { width: 12px; height: 12px; }
.apm-status-strip .partial { color: #d29922; }
.registry-sync-status { margin: -4px 0 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; color: var(--text-dim); font-size: 10px; }
.registry-sync-title { display: flex; align-items: center; gap: 5px; font-weight: 700; color: var(--text); }
.registry-sync-item { display: flex; align-items: center; gap: 5px; }
.registry-sync-item.partial { color: #d29922; }
.registry-sync-status svg { width: 12px; height: 12px; }
.registry-sync-status .btn { margin-left: auto; }
.apm-view-tabs { width: fit-content; margin-bottom: 12px; }
.apm-view-tabs button { min-width: 82px; height: 28px; font-size: 10px; }
.kpi-grid { display: grid; grid-template-columns: repeat(6, minmax(105px, 1fr)); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; margin-bottom: 12px; }
.kpi-grid.compact { grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); }
.resource-metric-section { margin-bottom: 18px; }
.resource-coverage { min-width: 0; padding-top: 5px; border-top: 1px solid var(--border); color: var(--text-dim); font-size: 10px; }
.resource-coverage summary { cursor: pointer; line-height: 1.4; }
.resource-coverage-list { max-height: 130px; overflow: auto; overflow-wrap: anywhere; margin: 5px 0 0; padding: 0 8px 0 20px; }
.resource-coverage-list li { padding: 2px 0; }
.resource-metric-header { display: flex; align-items: center; gap: 7px; margin-bottom: 8px; }
.resource-metric-header h3 { font-size: 12px; font-weight: 650; margin: 0; }
.resource-metric-header i { width: 14px; height: 14px; color: var(--text-dim); }
.resource-metric-count { color: var(--text-dim); font-size: 9px; margin-left: auto; }
.topology-only-strip { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 8px 11px; margin-bottom: 12px; border: 1px solid var(--border); border-radius: 7px; background: var(--surface); }
.topology-only-strip > i { width: 13px; height: 13px; color: var(--text-dim); }
.topology-only-title { color: var(--text-dim); font-size: 9px; }
.topology-only-item { display: inline-flex; align-items: center; gap: 5px; font-size: 10px; color: var(--text-dim); }
.topology-only-item i { width: 12px; height: 12px; }
.topology-only-item strong { font-size: 11px; color: var(--text); }
.kpi-item { min-width: 0; min-height: 74px; display: flex; flex-direction: column; justify-content: center; gap: 3px; border-right: 1px solid var(--border); padding: 9px 11px; background: var(--surface); }
.kpi-item:last-child { border-right: 0; }
.kpi-item span, .kpi-item small { color: var(--text-dim); font-size: 9px; }
.kpi-item strong { font-size: 16px; font-weight: 650; }
.chart-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.apm-empty { min-height: 320px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; color: var(--text-dim); text-align: center; }
.apm-empty svg { width: 30px; height: 30px; color: #3fb950; }
.apm-empty strong { color: var(--text); font-size: 13px; }
.apm-empty span { max-width: 430px; font-size: 10px; line-height: 1.5; }
.apm-empty.compact { min-height: 230px; border: 1px dashed var(--border); border-radius: 7px; }
.resource-table-wrap { overflow: auto; border: 1px solid var(--border); border-radius: 7px; }
.relationship-review { display: flex; flex-direction: column; gap: 10px; }
.relationship-intro { color: var(--text-dim); font-size: 10px; margin: 0; }
.relationship-review tr.pending td { background: color-mix(in srgb, var(--warning, #d29922) 7%, transparent); }
.relationship-status { font-size: 9px; padding: 2px 6px; border-radius: 999px; border: 1px solid var(--border); }
.relationship-status.suggested { color: #d29922; border-color: #d29922; }
.relationship-status.manual { color: #3fb950; border-color: #3fb950; }
.relationship-status.rejected { color: var(--text-dim); }
.relationship-actions { display: flex; gap: 5px; }
.relationship-reviewed { color: var(--text-dim); }
.registry-sync-item.pending-review { display: inline-flex; align-items: center; gap: 5px; background: none; border: 0; cursor: pointer; color: #d29922; font: inherit; padding: 0; }
.registry-sync-item.pending-review:hover { text-decoration: underline; }
.tab-badge { margin-left: 5px; padding: 1px 5px; border-radius: 999px; background: #d29922; color: #10141a; font-size: 9px; font-weight: 650; }
.resource-table-wrap td > small { display: block; margin-top: 2px; color: var(--text-dim); font-size: 9px; }
.collect-confirm { display: flex; flex-direction: column; gap: 10px; font-size: 11px; line-height: 1.5; }
.collect-confirm dl { margin: 0; border: 1px solid var(--border); border-radius: 6px; }
.collect-confirm dl div { display: flex; justify-content: space-between; padding: 7px 9px; border-bottom: 1px solid var(--border); }
.collect-confirm dl div:last-child { border-bottom: 0; }
.collect-confirm dd { margin: 0; font-weight: 700; }
.collect-warning { color: #d29922; }
.threshold-editor { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.threshold-editor > p, .threshold-editor > .alert-error { grid-column: 1 / -1; margin: 0; color: var(--text-dim); font-size: 10px; line-height: 1.5; }
.threshold-field { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr) 92px; align-items: center; gap: 5px 10px; border-bottom: 1px solid var(--border); padding: 8px 0; }
.threshold-toggle { min-width: 0; display: flex; align-items: center; gap: 7px; }
.threshold-toggle strong { font-size: 10px; }
.threshold-field small { grid-column: 1 / -1; color: var(--text-dim); font-size: 9px; line-height: 1.4; }
.threshold-field .ctrl-input { width: 92px; }
.architecture-link-editor { display: flex; flex-direction: column; gap: 10px; }
.architecture-link-editor label { display: flex; flex-direction: column; gap: 5px; color: var(--text-dim); font-size: 10px; }
.architecture-link-editor small { color: var(--text-dim); }
.architecture-link-warning { color: #d29922 !important; }
.kubernetes-preview { display: flex; flex-direction: column; gap: 10px; }
.kubernetes-preview label { display: flex; flex-direction: column; gap: 5px; color: var(--text-dim); font-size: 10px; }
.kubernetes-preview-stats { display: flex; gap: 8px; }
.kubernetes-preview-stats span, .kubernetes-preview-context { border: 1px solid var(--border); border-radius: 5px; padding: 8px; color: var(--text-dim); font-size: 10px; }
.kubernetes-preview-stats strong, .kubernetes-preview-context strong { color: var(--text); }
.kubernetes-preview-context { display: flex; flex-direction: column; gap: 3px; }
@media (max-width: 1100px) { .kpi-grid { grid-template-columns: repeat(3, 1fr); }.kpi-item:nth-child(3) { border-right: 0; }.chart-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 820px) { .apm-toolbar { align-items: flex-start; flex-direction: column; }.apm-toolbar-controls { width: 100%; flex-wrap: wrap; }.apm-layout { grid-template-columns: 170px minmax(0, 1fr); }.application-actions { align-items: flex-end; flex-direction: column; }.collection-state { max-width: 160px; }.chart-grid { grid-template-columns: 1fr; } }
@media (max-width: 620px) {
  .apm-view { position: fixed; inset: 102px 0 78px; z-index: 12; height: auto; }
  .apm-toolbar-controls select { width: calc(50% - 4px); }
  .range-control { order: 3; }
  .apm-layout { display: flex; flex-direction: column; }
  .application-list { max-height: 128px; border-right: 0; border-bottom: 1px solid var(--border); }
  .kpi-grid { grid-template-columns: repeat(2, 1fr); }
  .kpi-item:nth-child(3) { border-right: 1px solid var(--border); }
  .kpi-item:nth-child(even) { border-right: 0; }
  .application-header { align-items: flex-start; }
  .apm-status-strip { align-items: flex-start; flex-direction: column; gap: 6px; padding: 8px 0; }
  .threshold-editor { grid-template-columns: 1fr; }
}
</style>
