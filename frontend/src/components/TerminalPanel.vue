<template>
  <div>
  <Transition name="term-slide">
  <div
    v-show="store.visible"
    class="term-panel"
    :class="{ minimised }"
    :style="minimised ? {} : { height: store.height + 'px' }"
    ref="panelRef"
  >
    <!-- Resize handle -->
    <div class="term-resize-handle" @mousedown="startResize"></div>

    <!-- ── Header ──────────────────────────────────────────────────────── -->
    <div class="term-header">
      <div class="term-tabs">
        <div
          v-for="tab in store.tabs"
          :key="tab.id"
          :class="['term-tab', { active: tab.id === store.activeId }, `tab-ctx-${tab.context || 'pod'}`]"
          @click.self="store.activateTab(tab.id)"
        >
          <span :class="['tab-dot', { streaming: tab.streaming, stopped: !tab.streaming }]"></span>
          <!-- Context chip -->
          <span
            class="tab-prov-chip" :style="{ '--prov': providerMeta(tab.provider || 'kubernetes').color }"
            :title="store.capabilityRegistry.filter(c => c.provider === tab.provider).map(c => `${c.id}: ${c.status}`).join('\n')"
          >{{ providerMeta(tab.provider || 'kubernetes').label }}</span>
          <input
            v-if="renamingTab === tab.id" v-model="renameText" class="tab-rename"
            :aria-label="t('console.rename')"
            @click.stop @keydown.enter="commitRename(tab)" @keydown.esc="renamingTab = null" @blur="commitRename(tab)"
          />
          <span
            v-else class="tab-label" :title="`${tab.label || tab.pod} — ${t('term.renameHint')}`"
            @click="store.activateTab(tab.id)" @dblclick.stop="startRename(tab)"
          >{{ middleTruncate(tab.label || tab.pod, 24) }}</span>
          <button class="tab-close" :title="t('term.closeTab')" @click.stop="closeTab(tab.id)">✕</button>
        </div>
      </div>

      <div class="term-header-actions">
        <select
          v-if="activeTab?.type === 'log' && activeTab.resourceType !== 'pods' && activeLogPods.length"
          class="ctrl-select sm term-pod-select"
          v-model="activePod"
          :title="t('term.filterPod')"
          @change="changePod"
        >
          <option value="">{{ t('term.allPods') }}</option>
          <option v-for="pod in activeLogPods" :key="pod" :value="pod">{{ pod }}</option>
        </select>
        <!-- Container selector (pod exec only) -->
        <select
          v-if="activeTab?.context === 'pod' || !activeTab?.context"
          class="ctrl-select sm"
          v-model="activeContainer"
          @change="changeContainer"
        >
          <option v-for="c in activeTabContainers" :key="c" :value="c">{{ c }}</option>
        </select>
        <!-- Previous logs toggle (log tabs only) -->
        <label v-if="activeTab && !isShellTab" class="chk-label"><input type="checkbox" v-model="showPrevious" /> {{ t('term.previous') }}</label>
        <div class="term-btn-sep"></div>
        <button
          v-if="activeTab"
          class="btn btn-icon"
          :class="{ primary: filtersOpen || filtersActive }"
          :title="t('term.searchFilter')"
          @click="filtersOpen = !filtersOpen"
        ><i data-lucide="search"></i></button>
        <button v-if="activeTab" class="btn btn-icon" :title="t('term.download')" @click="downloadLogs"><i data-lucide="download"></i></button>
        <button v-if="activeTab" class="btn btn-icon" :title="t('term.copySelection')" @click="copySelectedOutput"><i data-lucide="copy"></i></button>
        <button v-if="activeTab" class="btn btn-icon" :title="t('term.copyOutput')" @click="copyAllOutput"><i data-lucide="clipboard"></i></button>
        <button v-if="isShellTab" class="btn btn-icon" :title="t('term.paste')" @click="pasteIntoInput"><i data-lucide="clipboard-paste"></i></button>
        <button
          v-if="activeTab && activeTab.connectionState !== 'connected'"
          class="btn btn-icon primary"
          :title="t('term.reconnect')"
          @click="emit('restartStream', activeTab, showPrevious)"
        ><i data-lucide="refresh-cw"></i></button>
        <button class="btn btn-icon" :title="t('term.clear')" @click="clearLogs"><i data-lucide="eraser"></i></button>
        <button v-if="isShellTab" class="btn btn-icon" :title="t('term.clearHistory')" @click="clearActiveHistory"><i data-lucide="history"></i></button>
        <button class="btn btn-icon" :class="{ primary: store.wrap }" :title="t('term.wrap')" @click="store.wrap = !store.wrap"><i data-lucide="wrap-text"></i></button>
        <button
          v-if="activeTab && !isShellTab"
          class="btn btn-icon"
          :class="{ primary: followLogs }"
          :title="t('term.follow')"
          @click="enableFollow"
        ><i data-lucide="radio"></i></button>
        <button class="btn btn-icon" :title="t('term.scrollEnd')" @click="scrollEnd"><i data-lucide="arrow-down-to-line"></i></button>
        <div class="term-btn-sep"></div>
        <!-- File browser toggle (local shell only) -->
        <button
          v-if="activeTab?.context === 'local'"
          :class="['btn btn-icon', { primary: showBrowser }]"
          :title="t('term.fileBrowser')"
          @click="toggleBrowser"
        ><i data-lucide="folder-open"></i></button>
        <!-- Help toggle -->
        <button
          :class="['btn btn-icon', { primary: showHelp }]"
          :title="t('term.shortcuts')"
          @click="showHelp = !showHelp"
        ><i data-lucide="circle-help"></i></button>
        <div class="term-btn-sep"></div>
        <button class="btn btn-icon stop" :title="t('term.stop')" @click="stopActive"><i data-lucide="square"></i></button>
        <button class="btn btn-icon" :title="t('term.popOut')" @click="popOut"><i data-lucide="external-link"></i></button>
        <button class="btn btn-icon" :title="t('term.minimise')" @click="minimised = !minimised"><i data-lucide="minus"></i></button>
        <button class="btn btn-icon" :title="t('term.closeAll')" @click="closeAll"><i data-lucide="x"></i></button>
      </div>
    </div>

    <div v-if="filtersOpen && activeTab && !minimised" class="term-filterbar">
      <div class="term-filter-group search">
        <i data-lucide="search"></i>
        <input v-model="logSearch" class="term-filter-input" :placeholder="t('term.searchLogs')" spellcheck="false" />
      </div>
      <label class="term-filter-group">
        <span>{{ t('term.from') }}</span>
        <input v-model="logFrom" class="term-filter-input date" type="datetime-local" />
      </label>
      <label class="term-filter-group">
        <span>{{ t('term.to') }}</span>
        <input v-model="logTo" class="term-filter-input date" type="datetime-local" />
      </label>
      <span class="term-filter-count">{{ t('term.linesOf', { n: filteredLineCount, total: lineCount }) }}</span>
      <button class="btn sm" :disabled="!filtersActive" @click="clearFilters">{{ t('term.clearFilters') }}</button>
    </div>

    <!-- ── Help overlay ─────────────────────────────────────────────────── -->
    <Transition name="help-slide">
    <div v-if="showHelp && !minimised" class="term-help">
      <div class="term-help-cols">
        <div>
          <div class="term-help-section">{{ t('term.helpShell') }}</div>
          <table class="term-help-table"><tbody>
            <tr><td><kbd>↑</kbd><kbd>↓</kbd></td><td>{{ t('term.helpHistory') }}</td></tr>
            <tr><td><kbd>Tab</kbd></td><td>{{ t('term.helpAutocomplete') }}</td></tr>
            <tr><td><kbd>Enter</kbd></td><td>{{ t('term.helpSend') }}</td></tr>
            <tr><td><kbd>Ctrl+C</kbd></td><td>{{ t('term.helpInterrupt') }}</td></tr>
            <tr><td><kbd>Ctrl+D</kbd></td><td>{{ t('term.helpEof') }}</td></tr>
            <tr><td><kbd>Ctrl+L</kbd></td><td>{{ t('term.helpClear') }}</td></tr>
          </tbody></table>
        </div>
        <div>
          <div class="term-help-section">{{ t('term.fileBrowser') }}</div>
          <table class="term-help-table"><tbody>
            <tr><td>{{ t('term.helpClick') }} 📁</td><td>{{ t('term.helpNavigate') }} <code>cd</code></td></tr>
            <tr><td>{{ t('term.helpClick') }} 📄</td><td>{{ t('term.helpPreview') }}</td></tr>
            <tr><td>{{ t('term.helpDoubleClick') }}</td><td>{{ t('term.helpInsertPath') }}</td></tr>
            <tr><td>↑ ({{ t('term.helpTop') }})</td><td>{{ t('term.helpParent') }}</td></tr>
          </tbody></table>
          <div class="term-help-section" style="margin-top:8px">{{ t('term.helpColours') }}</div>
          <table class="term-help-table"><tbody>
            <tr><td><span class="th-dot err"></span></td><td>{{ t('term.helpError') }}</td></tr>
            <tr><td><span class="th-dot warn"></span></td><td>{{ t('term.helpWarning') }}</td></tr>
            <tr><td><span class="th-dot ok"></span></td><td>{{ t('term.helpSuccess') }}</td></tr>
            <tr><td><span class="th-dot sys"></span></td><td>{{ t('term.helpSystem') }}</td></tr>
          </tbody></table>
        </div>
        <div>
          <div class="term-help-section">{{ t('term.helpCommands') }}</div>
          <table class="term-help-table"><tbody>
            <tr><td><code>ls -la</code></td><td>{{ t('term.cmdList') }}</td></tr>
            <tr><td><code>pwd</code></td><td>{{ t('term.cmdPwd') }}</td></tr>
            <tr><td><code>env</code></td><td>{{ t('term.cmdEnv') }}</td></tr>
            <tr><td><code>ps aux</code></td><td>{{ t('term.cmdPs') }}</td></tr>
            <tr><td><code>cat /etc/os-release</code></td><td>{{ t('term.cmdOs') }}</td></tr>
            <tr><td><code>df -h</code></td><td>{{ t('term.cmdDisk') }}</td></tr>
            <tr><td><code>top</code> / <code>htop</code></td><td>{{ t('term.cmdTop') }}</td></tr>
            <tr><td><code>curl -I &lt;url&gt;</code></td><td>{{ t('term.cmdCurl') }}</td></tr>
          </tbody></table>
        </div>
      </div>
    </div>
    </Transition>

    <!-- ── Body: optional file browser + output ─────────────────────────── -->
    <div v-show="!minimised" class="term-main-body">

      <!-- File browser (local shell only) -->
      <div v-show="activeTab?.context === 'local' && showBrowser" class="term-filebrowser">
        <!-- Breadcrumb -->
        <div class="term-fb-crumb">
        <span
            v-for="(seg, i) in browserCrumbs"
            :key="seg.path"
            class="fb-crumb-item"
          >
            <span v-if="i > 0" class="fb-sep">{{ browserSep }}</span>
            <span class="fb-seg" @click="browseNavigate(seg.path)" :title="seg.path">{{ seg.label }}</span>
          </span>
          <span class="fb-refresh" @click="refreshBrowser" :title="t('action.refresh')">↻</span>
        </div>
        <!-- Entries -->
        <div class="term-fb-entries" ref="fbEntriesRef">
          <div v-if="browserLoading" class="fb-msg">{{ t('common.loading') }}</div>
          <div v-else-if="browserErr" class="fb-msg err">{{ browserErr }}</div>
          <template v-else>
            <div v-if="browserParent" class="fb-entry fb-dir" @click="browseNavigate(browserParent)" :title="t('term.helpParent')">
              <span class="fb-icon">↑</span><span>..</span>
            </div>
            <div
              v-for="e in browserEntries"
              :key="e.name"
              :class="['fb-entry', e.isDir ? 'fb-dir' : 'fb-file']"
              @click="fbClick(e)"
              @dblclick="fbDblClick(e)"
              :title="e.name + (e.sizeHuman ? ' · ' + e.sizeHuman : '')"
            >
              <span class="fb-icon">{{ e.isDir ? '📁' : fileIcon(e.icon) }}</span>
              <span class="fb-name">{{ e.name }}</span>
              <span v-if="!e.isDir" class="fb-size">{{ e.sizeHuman }}</span>
            </div>
            <div v-if="!browserEntries.length" class="fb-msg">{{ t('term.emptyDir') }}</div>
          </template>
        </div>
      </div>

      <!-- Terminal output -->
      <div
        class="term-body"
        :class="{ wrap: store.wrap }"
        ref="bodyRef"
        v-html="bodyHtml"
        @scroll="handleBodyScroll"
      ></div>
    </div>

    <!-- ── Exec / Shell input bar ────────────────────────────────────────── -->
    <div v-if="isShellTab && !minimised" class="term-input-bar">
      <span :class="['term-prompt', activeTab?.streaming ? 'active' : 'inactive']">❯</span>
      <input
        ref="inputRef"
        v-model="cmdInput"
        class="term-input-field"
        autocomplete="off"
        spellcheck="false"
        :placeholder="shellPlaceholder"
        :disabled="!activeTab?.streaming"
        @keydown.enter.prevent="sendInput"
        @keydown.up.prevent="historyUp"
        @keydown.down.prevent="historyDown"
        @keydown.tab.prevent="tabComplete"
        @keydown.exact.ctrl.c.prevent="sendCtrlC"
        @keydown.exact.ctrl.l.prevent="clearLogs"
        @keydown.exact.ctrl.d.prevent="sendCtrlD"
      />
      <!-- Suggestion chip -->
      <span v-if="suggestion" class="term-suggestion" @click="applySuggestion">{{ suggestion }}</span>
      <button class="btn btn-icon" :title="t('term.interrupt')" @click="sendCtrlC"><i data-lucide="x-circle"></i></button>
    </div>

    <!-- ── Footer ────────────────────────────────────────────────────────── -->
    <div v-show="!minimised" class="term-footer" ref="footerRef">
      <span>{{ statusText }}</span>
      <span v-if="clipboardMsg" class="text-dim">{{ clipboardMsg }}</span>
      <span v-if="activeTab?.context === 'local'" class="term-footer-cwd text-dim">{{ browserCwd }}</span>
      <span v-if="filtersActive" class="text-dim">{{ t('term.filtered', { n: filteredLineCount }) }}</span>
      <span id="termLineCount" style="margin-left:auto">{{ t('term.lines', { n: lineCount }) }}</span>
      <div v-if="activeTab && !isShellTab" class="term-log-nav">
        <button class="btn btn-icon" :title="t('term.olderBlock')" :disabled="!hasOlderLogs" @click="showOlderLogs"><i data-lucide="chevron-up"></i></button>
        <span>{{ visibleRangeLabel }}</span>
        <button class="btn btn-icon" :title="t('term.newerBlock')" :disabled="!hasNewerLogs" @click="showNewerLogs"><i data-lucide="chevron-down"></i></button>
      </div>
    </div>
  </div>
  </Transition>

  <!-- File viewer / editor modal -->
  <FileViewerModal
    v-if="fileViewerPath"
    :filePath="fileViewerPath"
    :initialMode="fileViewerMode"
    @close="onViewerClose"
    @saved="onViewerSaved"
  />
  </div>
</template>

<script setup>
import { providerMeta, middleTruncate } from '../composables/consoleConnections'
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useI18n } from '../composables/useI18n.js'

const { t } = useI18n()

// Double-click a tab name to rename it (#63); the name is persisted with the tab.
const renamingTab = ref(null)
const renameText = ref('')
function startRename(tab) {
  renamingTab.value = tab.id
  renameText.value = tab.label || tab.pod || ''
  nextTick(() => document.querySelector('.tab-rename')?.select())
}
function commitRename(tab) {
  if (renamingTab.value !== tab.id) return
  store.renameTab(tab.id, renameText.value)
  renamingTab.value = null
}
import { useTerminalStore } from '../stores/useTerminalStore'
import { createIcons, icons } from 'lucide'
import FileViewerModal from './FileViewerModal.vue'

const store = useTerminalStore()
const bodyRef      = ref(null)
const panelRef     = ref(null)
const inputRef     = ref(null)
const fbEntriesRef = ref(null)
const minimised    = ref(false)
const showPrevious = ref(false)
const showHelp     = ref(false)
const showBrowser  = ref(true)
const filtersOpen  = ref(false)
const logSearch    = ref('')
const logFrom      = ref('')
const logTo        = ref('')
const cmdInput     = ref('')
const clipboardMsg = ref('')
const followLogs    = ref(true)
const visibleEnd    = ref(null)
let resizing = false, startY = 0, startH = 0
let clipboardTimer = null
const LOG_RENDER_WINDOW = 1000

// File viewer modal
const fileViewerPath = ref(null)
const fileViewerMode = ref('auto')

// ── Context labels ─────────────────────────────────────────────────────────

// ── Current tab state ──────────────────────────────────────────────────────
const activeTab           = computed(() => store.tabs.find(t => t.id === store.activeId) || null)
const isShellTab          = computed(() => ['exec', 'docker-exec', 'local', 'ec2', 'ssm', 'gcp', 'gcp-ssh'].includes(activeTab.value?.type))
const activeTabContainers = computed(() => activeTab.value?.containers || [])
const activeLogPods       = computed(() => activeTab.value?.logPods || [])
const activeContainer     = ref('')
const activePod           = ref('')
const filtersActive       = computed(() => !!logSearch.value.trim() || !!logFrom.value || !!logTo.value)
const filteredEntries     = computed(() => filterEntries(activeTab.value))
const filteredLineCount   = computed(() => filteredEntries.value.length)
const renderedEnd         = computed(() => followLogs.value
  ? filteredEntries.value.length
  : Math.min(visibleEnd.value ?? filteredEntries.value.length, filteredEntries.value.length))
const renderedStart       = computed(() => Math.max(0, renderedEnd.value - LOG_RENDER_WINDOW))
const renderedEntries     = computed(() => filteredEntries.value.slice(renderedStart.value, renderedEnd.value))
const bodyHtml            = computed(() => renderedEntries.value.map(entryToHtml).join(''))
const lineCount           = computed(() => activeTab.value?.lineCount ?? 0)
const hasOlderLogs        = computed(() => renderedStart.value > 0)
const hasNewerLogs        = computed(() => renderedEnd.value < filteredEntries.value.length)
const visibleRangeLabel   = computed(() => {
  if (!filteredEntries.value.length) return '0 / 0'
  return `${renderedStart.value + 1}-${renderedEnd.value} / ${filteredEntries.value.length}`
})

const statusText = computed(() => {
  const tab = activeTab.value
  if (!tab) return t('term.idle')
  const label = tab.label || tab.pod || 'Shell'
  return tab.streaming ? `● ${label}` : `○ ${label} (${t('term.ended')})`
})

const shellPlaceholder = computed(() => {
  if (!activeTab.value?.streaming) return t('term.sessionEnded')
  return suggestion.value
    ? `${cmdInput.value}${suggestion.value}  (${t('term.tabComplete')})`
    : t('term.inputPlaceholder')
})

watch(activeTab, tab => {
  if (tab) activeContainer.value = tab.container || ''
  activePod.value = tab?.selectedPod || ''
  followLogs.value = true
  visibleEnd.value = null
  showHelp.value = false
  clearFilters()
  nextTick(() => createIcons({ icons }))
  // Seed browser when switching to a local tab
  if (tab?.context === 'local' && !browserCwd.value) {
    fetchBrowser(null)
  }
})

// React to CWD changes pushed by the shell (via {type:'cwd'} WS message)
watch(
  () => activeTab.value?.cwd,
  (newCwd) => {
    if (!newCwd || activeTab.value?.context !== 'local') return
    if (newCwd !== browserCwd.value) {
      fetchBrowser(newCwd)
    }
  }
)

watch(bodyHtml, () => {
  if (!followLogs.value) return
  nextTick(() => {
    if (bodyRef.value) bodyRef.value.scrollTop = bodyRef.value.scrollHeight
  })
}, { flush: 'post' })

watch([logSearch, logFrom, logTo], () => {
  followLogs.value = true
  visibleEnd.value = null
})

watch(isShellTab, v => { if (v) nextTick(() => inputRef.value?.focus()) })
// The checkbox mirrors the tab (a tab opened from the inspector for the
// previous instance starts checked); syncing it on a tab switch is not a
// request to restart that tab's stream.
let syncingPrevious = false
watch(activeTab, tab => {
  if (showPrevious.value === !!tab?.previous) return
  syncingPrevious = true
  showPrevious.value = !!tab?.previous
  nextTick(() => { syncingPrevious = false })
}, { immediate: true })

watch(showPrevious, val => {
  const tab = activeTab.value
  if (syncingPrevious || !tab || isShellTab.value) return
  tab.previous = val
  store.stopStream(tab)
  clearLogs()
  emit('restartStream', tab, val)
})

// ── Tab actions ────────────────────────────────────────────────────────────
function closeTab(id) { store.closeTab(id) }
function closeAll()   { [...store.tabs].forEach(t => store.closeTab(t.id)) }
function clearLogs()  {
  if (!activeTab.value) return
  activeTab.value.lines     = []
  activeTab.value.entries   = []
  activeTab.value.lineCount = 0
  followLogs.value = true
  visibleEnd.value = null
}
function stopActive() { if (activeTab.value) store.stopStream(activeTab.value) }
function scrollEnd()  {
  if (!isShellTab.value) enableFollow()
  else if (bodyRef.value) bodyRef.value.scrollTop = bodyRef.value.scrollHeight
}

function enableFollow() {
  followLogs.value = true
  visibleEnd.value = null
  nextTick(() => {
    if (bodyRef.value) bodyRef.value.scrollTop = bodyRef.value.scrollHeight
  })
}

function handleBodyScroll() {
  const body = bodyRef.value
  if (!body || !followLogs.value || isShellTab.value) return
  const distanceFromEnd = body.scrollHeight - body.scrollTop - body.clientHeight
  if (distanceFromEnd > 32) {
    visibleEnd.value = filteredEntries.value.length
    followLogs.value = false
  }
}

function showOlderLogs() {
  if (!hasOlderLogs.value) return
  const currentEnd = followLogs.value ? filteredEntries.value.length : renderedEnd.value
  followLogs.value = false
  visibleEnd.value = Math.max(LOG_RENDER_WINDOW, currentEnd - LOG_RENDER_WINDOW)
  nextTick(() => { if (bodyRef.value) bodyRef.value.scrollTop = 0 })
}

function showNewerLogs() {
  if (!hasNewerLogs.value) return
  const nextEnd = Math.min(filteredEntries.value.length, renderedEnd.value + LOG_RENDER_WINDOW)
  if (nextEnd === filteredEntries.value.length) {
    enableFollow()
    return
  }
  visibleEnd.value = nextEnd
  nextTick(() => { if (bodyRef.value) bodyRef.value.scrollTop = 0 })
}

function changeContainer() {
  if (!activeTab.value) return
  activeTab.value.container = activeContainer.value
  store.stopStream(activeTab.value)
  clearLogs()
  emit('restartStream', activeTab.value, showPrevious.value)
}

function changePod() {
  if (!activeTab.value || activeTab.value.type !== 'log') return
  activeTab.value.selectedPod = activePod.value
  store.stopStream(activeTab.value)
  clearLogs()
  emit('restartStream', activeTab.value, showPrevious.value)
}

function popOut() {
  const tab = activeTab.value
  if (!tab) return
  const w = window.open('', '_blank', 'width=900,height=600')
  w.document.write(`<html><body style="background:#111;color:#ccc;font-family:monospace;font-size:12px;white-space:pre-wrap;padding:10px">${bodyHtml.value}</body></html>`)
}

function clearFilters() {
  logSearch.value = ''
  logFrom.value = ''
  logTo.value = ''
}

function filterEntries(tab) {
  if (!tab) return []
  const entries = tab.entries?.length ? tab.entries : (tab.lines || []).map((html, index) => ({ html, text: htmlToText(html), ts: '', time: index, cls: '' }))
  const query = logSearch.value.trim().toLowerCase()
  const from = logFrom.value ? new Date(logFrom.value).getTime() : null
  const to = logTo.value ? new Date(logTo.value).getTime() : null
  return entries.filter(entry => {
    const text = entry.text || htmlToText(entry.html || '')
    if (query && !text.toLowerCase().includes(query)) return false
    const time = entry.serializedAt || entry.time
    if (from && time < from) return false
    if (to && time > to) return false
    return true
  })
}

function entryToHtml(entry) {
  const text = escapeHtml(entry.text || htmlToText(entry.html || ''))
  const highlighted = highlightText(text)
  return `<div class="term-line${entry.cls ? ' ' + entry.cls : ''}"><span class="ts">${entry.ts || ''}</span>${highlighted}</div>`
}

function highlightText(escapedText) {
  const query = logSearch.value.trim()
  if (!query) return escapedText
  const safe = escapeRegExp(escapeHtml(query))
  return escapedText.replace(new RegExp(safe, 'gi'), match => `<mark class="term-mark">${match}</mark>`)
}

function downloadLogs() {
  const tab = activeTab.value
  if (!tab) return
  const text = filteredEntries.value.map(entry => entry.text || htmlToText(entry.html || '')).join('\n')
  const blob = new Blob([text + (text ? '\n' : '')], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${safeFileName(tab.label || tab.pod || 'logs')}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function getOutputText(entries = filteredEntries.value) {
  return entries.map(entry => entry.text || htmlToText(entry.html || '')).join('\n')
}

function getSelectedOutputText() {
  const selection = window.getSelection?.()
  if (!selection || selection.isCollapsed || !bodyRef.value) return ''
  const anchorNode = selection.anchorNode
  const focusNode = selection.focusNode
  if (!bodyRef.value.contains(anchorNode) && !bodyRef.value.contains(focusNode)) return ''
  return selection.toString()
}

async function writeClipboardText(text, successMsg = 'Copiado') {
  if (!text) {
    showClipboardMsg(t('term.nothingToCopy'))
    return false
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      textarea.remove()
    }
    showClipboardMsg(successMsg)
    return true
  } catch (_) {
    showClipboardMsg(t('term.copyFailed'))
    return false
  }
}

function copySelectedOutput() {
  writeClipboardText(getSelectedOutputText(), t('term.selectionCopied'))
}

function copyAllOutput() {
  writeClipboardText(getOutputText(), t('term.outputCopied'))
}

async function pasteIntoInput() {
  if (!isShellTab.value) return
  try {
    const text = await navigator.clipboard?.readText?.()
    if (!text) {
      showClipboardMsg(t('term.clipboardEmpty'))
      return
    }
    if (text.includes('\n') && !confirm(t('term.pasteMultiline'))) return
    cmdInput.value += text
    showClipboardMsg(t('term.pasted'))
    nextTick(() => inputRef.value?.focus())
  } catch (_) {
    showClipboardMsg(t('term.clipboardFailed'))
  }
}

function showClipboardMsg(message) {
  clipboardMsg.value = message
  clearTimeout(clipboardTimer)
  clipboardTimer = setTimeout(() => { clipboardMsg.value = '' }, 1800)
}

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function htmlToText(html) {
  return String(html).replace(/<span class="ts">.*?<\/span>/g, '').replace(/<[^>]+>/g, '')
}

function safeFileName(name) {
  return String(name).replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'logs'
}

// ── Shell input ────────────────────────────────────────────────────────────
const historyIdx = ref(-1)
const suggestion = ref('')

function sendInput() {
  const tab = activeTab.value
  if (!tab?.ws || tab.ws.readyState !== 1) return
  const cmd = cmdInput.value
  store.pushHistory(tab, cmd)
  historyIdx.value = -1
  suggestion.value = ''
  tab.ws.send(JSON.stringify({ action: 'stdin', data: cmd + '\n' }))
  store.pushLine(tab, cmd, 'cmd')
  cmdInput.value = ''
}

function historyUp() {
  const history = activeTab.value ? store.historyFor(activeTab.value) : []
  if (!history.length) return
  historyIdx.value = Math.min(historyIdx.value + 1, history.length - 1)
  cmdInput.value   = history[historyIdx.value]
  suggestion.value = ''
}

function historyDown() {
  const history = activeTab.value ? store.historyFor(activeTab.value) : []
  if (historyIdx.value <= 0) { historyIdx.value = -1; cmdInput.value = ''; return }
  historyIdx.value--
  cmdInput.value   = history[historyIdx.value]
  suggestion.value = ''
}

function clearActiveHistory() {
  if (!activeTab.value) return
  store.clearHistory(activeTab.value)
  historyIdx.value = -1
}

function sendCtrlC() {
  const tab = activeTab.value
  if (!tab?.ws || tab.ws.readyState !== 1) return
  tab.ws.send(JSON.stringify({ action: 'stdin', data: '\x03' }))
}
function sendCtrlD() {
  const tab = activeTab.value
  if (!tab?.ws || tab.ws.readyState !== 1) return
  tab.ws.send(JSON.stringify({ action: 'stdin', data: '\x04' }))
}

// ── Autocomplete (Tab key) ─────────────────────────────────────────────────
async function tabComplete() {
  const tab = activeTab.value
  if (!tab) return

  // For pod exec: always send Tab directly to the remote shell — no local interference
  if (tab.context === 'pod' || tab.type === 'exec') {
    if (tab.ws?.readyState === 1) {
      tab.ws.send(JSON.stringify({ action: 'stdin', data: '\t' }))
    }
    return
  }

  // Local shell: use local filesystem for completion
  const input     = cmdInput.value
  const lastSpace = Math.max(input.lastIndexOf(' '), input.lastIndexOf('\t'))
  const token     = lastSpace >= 0 ? input.slice(lastSpace + 1) : input
  const prefix    = lastSpace >= 0 ? input.slice(0, lastSpace + 1) : ''

  if (!token) {
    showHistorySuggestions(input)
    return
  }

  // 1. Try to complete from file browser entries (current directory)
  if (browserEntries.value.length) {
    const sep     = browserSep.value
    const hasPath = token.includes('/') || token.includes('\\')
    if (!hasPath) {
      const matches = browserEntries.value
        .filter(e => e.name.toLowerCase().startsWith(token.toLowerCase()))
        .map(e => e.name + (e.isDir ? sep : ''))
      if (matches.length === 1) {
        cmdInput.value   = prefix + matches[0]
        suggestion.value = ''
        return
      }
      if (matches.length > 1) {
        store.pushLine(tab, '  ' + matches.join('   '), 'sys')
        scrollEnd()
        return
      }
    }
  }

  // 2. Query API for deeper path completion
  await apiPathComplete(prefix, token)
}

function showHistorySuggestions(input) {
  const history = activeTab.value ? store.historyFor(activeTab.value) : []
  if (!history.length) return
  const matches = history.filter(c => c.startsWith(input))
  if (matches.length) {
    store.pushLine(activeTab.value, '  ' + matches.slice(0, 8).join('  |  '), 'sys')
    scrollEnd()
  }
}

async function apiPathComplete(prefix, token) {
  const sep  = browserSep.value || '/'
  const isPathToken = token.includes('/') || token.includes('\\')
  if (!isPathToken) return

  const lastSep = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'))
  const dir     = lastSep >= 0 ? token.slice(0, lastSep + 1) : (browserCwd.value || '')
  const stub    = lastSep >= 0 ? token.slice(lastSep + 1) : token

  try {
    const res  = await fetch(`/api/local/ls?path=${encodeURIComponent(dir || browserCwd.value)}`)
    if (!res.ok) return
    const data = await res.json()
    const matches = data.entries
      .filter(e => e.name.toLowerCase().startsWith(stub.toLowerCase()))
      .map(e => dir + e.name + (e.isDir ? sep : ''))
    if (matches.length === 1) {
      cmdInput.value   = prefix + matches[0]
      suggestion.value = ''
    } else if (matches.length > 1) {
      store.pushLine(activeTab.value, '  ' + matches.map(m => m.split(sep).pop()).join('   '), 'sys')
      scrollEnd()
    }
  } catch (_) {}
}

// Inline suggestion: show suffix of best history match as ghost text (local only)
watch(cmdInput, val => {
  if (!val || historyIdx.value >= 0 || activeTab.value?.context !== 'local') {
    suggestion.value = ''
    return
  }
  const match = store.historyFor(activeTab.value).find(c => c.startsWith(val) && c !== val)
  suggestion.value = match ? match.slice(val.length) : ''
})

function applySuggestion() {
  if (suggestion.value) {
    cmdInput.value  += suggestion.value
    suggestion.value = ''
  }
}

// ── File browser ───────────────────────────────────────────────────────────
const browserCwd     = ref('')
const browserParent  = ref(null)
const browserSep     = ref('/')
const browserEntries = ref([])
const browserLoading = ref(false)
const browserErr     = ref('')
let browserRefreshTimer = null  // kept for potential future use

const browserCrumbs = computed(() => {
  if (!browserCwd.value) return []
  const sep  = browserSep.value
  const segs = []
  if (sep === '\\') {
    const parts = browserCwd.value.replace(/\\/g, '/').split('/').filter(Boolean)
    let built = ''
    for (const p of parts) {
      built = built ? built + '\\' + p : p
      segs.push({ label: p, path: p.includes(':') ? p + '\\' : built })
    }
  } else {
    segs.push({ label: '/', path: '/' })
    const parts = browserCwd.value.split('/').filter(Boolean)
    let built = ''
    for (const p of parts) { built += '/' + p; segs.push({ label: p, path: built }) }
  }
  return segs
})

async function fetchBrowser(dirPath) {
  // Only for local context
  if (activeTab.value?.context !== 'local') return

  browserLoading.value = true
  browserErr.value     = ''
  const path = dirPath || browserCwd.value || null
  const url  = path
    ? `/api/local/ls?path=${encodeURIComponent(path)}`
    : '/api/local/home'

  try {
    if (!path) {
      // Get home dir first
      const homeRes  = await fetch('/api/local/home')
      const homeData = await homeRes.json()
      return fetchBrowser(homeData.path)
    }
    const res  = await fetch(url)
    const data = await res.json()
    if (!res.ok) throw new Error(data.error)
    browserCwd.value     = data.path
    browserParent.value  = data.parent
    browserSep.value     = data.sep
    browserEntries.value = data.entries
  } catch (err) {
    browserErr.value = err.message
  } finally {
    browserLoading.value = false
  }
}

function refreshBrowser()   { fetchBrowser(browserCwd.value) }
function toggleBrowser()    { showBrowser.value = !showBrowser.value }

async function browseNavigate(dirPath) {
  // Update the browser immediately for snappy UX
  await fetchBrowser(dirPath)
  // Also cd in the shell (only local); the server's CWD probe will confirm and re-sync
  if (activeTab.value?.context === 'local' && activeTab.value?.ws?.readyState === 1) {
    const cmd = browserSep.value === '\\' ? `cd "${dirPath}"` : `cd '${dirPath}'`
    activeTab.value.ws.send(JSON.stringify({ action: 'stdin', data: cmd + '\n' }))
    store.pushLine(activeTab.value, cmd, 'cmd')
  }
  nextTick(() => inputRef.value?.focus())
}

function fbClick(entry) {
  const full = browserCwd.value.replace(/[\\/]$/, '') + browserSep.value + entry.name
  if (entry.isDir) {
    browseNavigate(full)
  } else {
    fbPreview(full)
  }
}

function fbDblClick(entry) {
  if (!entry.isDir) {
    const full = browserCwd.value.replace(/[\\/]$/, '') + browserSep.value + entry.name
    const sep  = cmdInput.value.length && !cmdInput.value.endsWith(' ') ? ' ' : ''
    const quoted = browserSep.value === '\\' ? `"${full}"` : `'${full}'`
    cmdInput.value += sep + quoted
    nextTick(() => inputRef.value?.focus())
  }
}

async function fbPreview(filePath) {
  fileViewerPath.value = filePath
  fileViewerMode.value = 'auto'
}

function onViewerClose() {
  fileViewerPath.value = null
}

function onViewerSaved(path) {
  if (activeTab.value) store.pushLine(activeTab.value, `✔ Saved: ${path}`, 'ok')
}

// File icon helper
const FILE_ICONS = {
  dir:'📁', code:'📝', json:'📋', config:'⚙', doc:'📄', web:'🌐',
  script:'📜', img:'🖼', archive:'📦', pdf:'📑', lock:'🔒', git:'🔀', file:'📄',
}
function fileIcon(icon) { return FILE_ICONS[icon] || FILE_ICONS.file }

// Heuristic: detect CWD from shell output (parse pwd / PS1 patterns)
function parseOutputForCwd() {
  if (activeTab.value?.context !== 'local') return
  const lastLines = activeTab.value?.lines?.slice(-3) || []
  for (const html of lastLines) {
    // Look for absolute paths in recent output
    const match = html.match(/([A-Za-z]:[\\/][^\s<"]+|\/[^\s<"]{3,})/)
    if (match) {
      const candidate = match[1]
      // Only update if it looks like a directory path we haven't seen
      if (candidate !== browserCwd.value && candidate.length > 2) {
        browserCwd.value = candidate
      }
    }
  }
}

// ── Resize ─────────────────────────────────────────────────────────────────
function startResize(e) {
  resizing = true
  startY = e.clientY
  startH = store.height
  document.addEventListener('mousemove', onResize)
  document.addEventListener('mouseup', stopResize)
}
function onResize(e) {
  if (!resizing) return
  store.height = Math.min(Math.max(120, startH - (e.clientY - startY)), window.innerHeight * 0.8)
}
function stopResize() {
  resizing = false
  document.removeEventListener('mousemove', onResize)
  document.removeEventListener('mouseup', stopResize)
}

const emit = defineEmits(['restartStream'])

onMounted(() => nextTick(() => createIcons({ icons })))
onUnmounted(() => {
  document.removeEventListener('mousemove', onResize)
  document.removeEventListener('mouseup', stopResize)
})
</script>
