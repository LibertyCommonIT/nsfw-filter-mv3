/* eslint-disable @typescript-eslint/strict-boolean-expressions */

import { setBackend, ready, enableProdMode } from '@tensorflow/tfjs'
import { load as loadModel } from 'nsfwjs'

import { ILogger, Logger } from '../utils/Logger'
import { SettingsState } from '../popup/redux/reducers/settings'
import { IReduxedStorage } from '../background/types'
import { RootState } from '../popup/redux/reducers'

import { Model } from '../background/Model'
import { DEFAULT_TAB_ID } from '../background/Queue/QueueBase'
import { QueueWrapper as Queue } from '../background/Queue/QueueWrapper'

enableProdMode()

// In-memory store — chrome.storage is not available in offscreen documents.
// Settings are pushed here from the service worker via messages.
const state: RootState = {
  settings: { logging: false, filterStrictness: 100, filterEffect: 'blur', trainedModel: 'MobileNet_v2' },
  statistics: { totalBlocked: 0 },
  appearance: { darkTheme: true }
}

const store: IReduxedStorage = {
  getState: () => state,
  dispatch: async (action) => {
    if ('payload' in action && 'totalBlocked' in (action.payload as object)) {
      const totalBlocked = (action.payload as { totalBlocked: number }).totalBlocked
      state.statistics.totalBlocked = totalBlocked
      // Relay to service worker which has chrome.storage access
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_TOTAL_BLOCKED', totalBlocked }).catch(() => {})
    }
  }
}

let attempts = 0
let initializationInProgress = false

type PendingPredict = { url: string, requestId: string, tabIdUrl: { tabId: number, tabUrl: string } }

// Register the listener immediately so no messages are dropped during model loading
let queue: Queue | null = null
let model: Model | null = null
let logger: ILogger = new Logger()
const buffered: PendingPredict[] = []

function reportPredictionFailure ({ url, requestId }: PendingPredict, error: string): void {
  chrome.runtime.sendMessage({
    type: 'PREDICTION_RESULT',
    requestId,
    result: false,
    url,
    error
  }).catch(() => {})
}

function dispatchPredict (url: string, requestId: string, tabIdUrl: { tabId: number, tabUrl: string }): void {
  if (queue === null) {
    buffered.push({ url, requestId, tabIdUrl })
    if (!initializationInProgress) {
      init().catch(error => logger.error(error))
    }
    return
  }
  queue.predict(url, tabIdUrl)
    .then(result => {
      chrome.runtime.sendMessage({ type: 'PREDICTION_RESULT', requestId, result, url }).catch(() => {})
    })
    .catch((err: Error) => {
      chrome.runtime.sendMessage({
        type: 'PREDICTION_RESULT', requestId, result: false, url, error: err.message
      }).catch(() => {})
    })
}

chrome.runtime.onMessage.addListener((message, _sender, _sendResponse) => {
  if (message.type === 'OFFSCREEN_INIT') {
    const settings = message.settings as SettingsState
    Object.assign(state.settings, settings)
    state.settings.filterStrictness = 100
    state.statistics.totalBlocked = message.totalBlocked as number ?? 0
    if (settings.logging) logger.enable()
  }

  if (message.type === 'OFFSCREEN_PREDICT') {
    const { url, requestId, tabIdUrl } = message
    const resolvedTabIdUrl = tabIdUrl ?? { tabId: DEFAULT_TAB_ID, tabUrl: `${DEFAULT_TAB_ID}` }
    dispatchPredict(url, requestId, resolvedTabIdUrl)
  }

  if (message.type === 'OFFSCREEN_TAB_ADD') queue?.addTabIdUrl(message.tabIdUrl)
  if (message.type === 'OFFSCREEN_TAB_UPDATE') queue?.updateTabIdUrl(message.tabIdUrl)
  if (message.type === 'OFFSCREEN_TAB_REMOVE') queue?.clearByTabId(message.tabId)
  if (message.type === 'OFFSCREEN_TAB_ACTIVATE') queue?.setActiveTabId(message.tabId)

  if (message.type === 'OFFSCREEN_CLEAR_CACHE') {
    const settings = message.settings as SettingsState
    Object.assign(state.settings, settings)
    state.settings.filterStrictness = 100
    settings.logging ? logger.enable() : logger.disable()
    model?.setSettings({ filterStrictness: 100 })
    queue?.clearCache()
  }
})

const patchGpuRequestAdapter = (): void => {
  const gpu = (navigator as any).gpu
  if (!gpu || typeof gpu.requestAdapter !== 'function') return

  const originalRequestAdapter = gpu.requestAdapter.bind(gpu)
  gpu.requestAdapter = (descriptor?: GPURequestAdapterOptions) => {
    if (descriptor && 'powerPreference' in descriptor) {
      const { powerPreference, ...rest } = descriptor as { powerPreference?: string }
      return originalRequestAdapter(rest as GPURequestAdapterOptions)
    }
    return originalRequestAdapter(descriptor)
  }
}

const init = async (): Promise<void> => {
  if (initializationInProgress) return
  initializationInProgress = true
  attempts = 0

  try {
    patchGpuRequestAdapter()

    // WebGPU doesn't use eval so it works within MV3 CSP; fall back to CPU if unavailable
    await import('@tensorflow/tfjs-backend-webgpu').catch(() => {})
    const gpuAvailable = await setBackend('webgpu').catch(() => false)
    if (!gpuAvailable) await setBackend('cpu')
    await ready()

    const load = (): void => {
      const { trainedModel, filterStrictness } = state.settings
      const modelPath = chrome.runtime.getURL(trainedModel === 'InceptionV3' ? 'models/inceptionv3/' : 'models/')
      const modelSize = trainedModel === 'InceptionV3' ? 299 : 224

      loadModel(modelPath, { type: 'graph', size: modelSize })
        .then(NSFWJSModel => {
          model = new Model(NSFWJSModel, logger, { filterStrictness })
          queue = new Queue(model, logger, store)
          initializationInProgress = false

          // Flush any requests that arrived before the model was ready
          for (const { url, requestId, tabIdUrl } of buffered) {
            dispatchPredict(url, requestId, tabIdUrl)
          }
          buffered.length = 0
        })
        .catch(error => {
          logger.error(error)
          attempts++
          if (attempts < 5) setTimeout(load, 200)
          else {
            initializationInProgress = false
            for (const pending of buffered.splice(0)) {
              reportPredictionFailure(pending, `Model failed to load: ${error.message as string}`)
            }
          }
          logger.log(`Reload model, attempt: ${attempts}`)
        })
    }

    load()
  } catch (error) {
    initializationInProgress = false
    const message = error instanceof Error ? error.message : String(error)
    for (const pending of buffered.splice(0)) {
      reportPredictionFailure(pending, `Model initialization failed: ${message}`)
    }
  }
}

init().catch(error => logger.error(error))
