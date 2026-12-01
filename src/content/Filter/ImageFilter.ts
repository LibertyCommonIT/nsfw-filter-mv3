import { DIAGNOSTIC_SWITCHES } from '../../utils/diagnosticSwitches'
import { PredictionRequest } from '../../utils/messages'

import { Filter } from './Filter'

const FILTER_EFFECT_BLUR = 'blur' as const
const FILTER_EFFECT_HIDE = 'hide' as const
const STATUS_PROCESSING = 'processing'
const STATUS_NSFW = 'nsfw'
const STATUS_SFW = 'sfw'
const CLASSIFICATION_RETRY_DELAYS = [2000, 5000, 15000]
const MAX_CLASSIFICATION_RETRIES = CLASSIFICATION_RETRY_DELAYS.length

type ClassificationRetry = {
  element: HTMLElement
  url: string
  retries: number
}

type ClassificationRetryState = {
  url: string
  retries: number
  queued: boolean
  inFlight: boolean
  exhausted: boolean
}

type imageFilterSettingsType = {
  filterEffect: typeof FILTER_EFFECT_BLUR | typeof FILTER_EFFECT_HIDE
}

export type IImageFilter = {
  analyzeImage: (image: HTMLImageElement, srcAttribute: boolean) => void
  analyzeElement: (element: HTMLElement, srcAttribute: boolean) => void
  setSettings: (settings: imageFilterSettingsType) => void
  checkStyleMutation: (element: HTMLElement) => void
}

export class ImageFilter extends Filter implements IImageFilter {
  private readonly MIN_IMAGE_SIZE: number
  private settings: imageFilterSettingsType
  private readonly retryStates: WeakMap<HTMLElement, ClassificationRetryState>
  private readonly retryQueue: ClassificationRetry[]
  private retryTimer: number | undefined
  private retryInProgress: boolean
  private retryBackoffIndex: number

  constructor () {
    super()
    this.MIN_IMAGE_SIZE = 41
    this.settings = { filterEffect: 'hide' }
    this.retryStates = new WeakMap()
    this.retryQueue = []
    this.retryInProgress = false
    this.retryBackoffIndex = 0
  }

  public setSettings (settings: imageFilterSettingsType): void {
    this.settings = settings
  }

  public analyzeImage (image: HTMLImageElement, srcAttribute: boolean = false): void {
    const url = this.getImageUrl(image)
    if (this.hasExhaustedRetries(image, url)) return
    const imageIsNotAnalyzed = srcAttribute || image.dataset.nsfwFilterStatus === undefined
    const isImageValid = url.length > 0 && ((image.width > this.MIN_IMAGE_SIZE && image.height > this.MIN_IMAGE_SIZE) || image.height === 0 || image.width === 0)

    if (imageIsNotAnalyzed && isImageValid) {
      image.dataset.nsfwFilterStatus = STATUS_PROCESSING
      this._analyzeElement(image, url)
    }
  }

  public analyzeElement (element: HTMLElement, srcAttribute: boolean = false): void {
    const url = this.getBackgroundImageUrl(element)
    if (url.length === 0) return
    if (this.hasExhaustedRetries(element, url)) return

    const elementIsNotAnalyzed = srcAttribute || element.dataset.nsfwFilterStatus === undefined
    if (!elementIsNotAnalyzed) return

    element.dataset.nsfwFilterStatus = STATUS_PROCESSING
    this._analyzeElement(element, url)
  }

  public checkStyleMutation (element: HTMLElement): void {
    const isStyleOutdated = this.isStyleOutdated(element)

    if (!isStyleOutdated) return

    const url = this.getBackgroundImageUrl(element)
    if (url.length === 0) return

    this.applyFilter(element, url)
  }

  private isStyleOutdated (element: HTMLElement): boolean {
    if (element.dataset.nsfwFilterStatus !== STATUS_NSFW) return false

    const style = element.getAttribute('style') ?? ''
    const isHideEffectOutdated = this.settings.filterEffect === FILTER_EFFECT_HIDE &&
      (!style.includes('filter: blur(100px)') || !style.includes('opacity: 0'))
    const isBlurEffectOutdated = this.settings.filterEffect === FILTER_EFFECT_BLUR && !style.includes('filter: blur(25px)')

    return isHideEffectOutdated || isBlurEffectOutdated
  }

  private async _analyzeElement (element: HTMLElement, url: string, retries: number = 0): Promise<void> {
    this.applyInitialBlur(element)

    console.log(`[IMGFILTER] image enqueued: ${url}`)
    console.log(`[IMGFILTER] classification started: ${url}`)
    try {
      const request = new PredictionRequest(url)
      const { result, message } = await this.requestToAnalyzeImage(request)
      if (message.includes('error: ')) {
        this.handleClassificationFailure(element, url, retries, message)
        return
      }

      console.log(`[IMGFILTER] classification finished (${result ? 'NSFW' : 'SFW'}): ${url}`)
      if (this.reanalyzeIfUrlChanged(element, url)) return

      this.clearRetryState(element, url)
      this.retryBackoffIndex = 0
      if (result) {
        element.dataset.nsfwFilterStatus = 'nsfw'
        this.applyFilter(element, url)
        this.blockedItems++
      } else {
        this.showElement(element, url)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.handleClassificationFailure(element, url, retries, message)
    }
  }

  private handleClassificationFailure (element: HTMLElement, url: string, retries: number, reason: string): void {
    console.log(`[IMGFILTER] classification errored (${reason}): ${url}`)
    if (this.reanalyzeIfUrlChanged(element, url)) return

    const state = this.getRetryState(element, url)
    state.inFlight = false
    state.retries = retries

    if (retries >= MAX_CLASSIFICATION_RETRIES) {
      state.exhausted = true
      console.log(`[IMGFILTER] classification retries exhausted; keeping image blurred: ${url}`)
      return
    }

    if (state.queued || state.inFlight) return

    state.queued = true
    this.retryQueue.push({ element, url, retries })
    if (retries > 0) {
      this.retryBackoffIndex = Math.min(this.retryBackoffIndex + 1, CLASSIFICATION_RETRY_DELAYS.length - 1)
    }
    this.scheduleClassificationRetry()
  }

  private scheduleClassificationRetry (): void {
    if (this.retryTimer !== undefined || this.retryInProgress || this.retryQueue.length === 0) return

    const delay = CLASSIFICATION_RETRY_DELAYS[this.retryBackoffIndex]
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = undefined
      const retry = this.retryQueue.shift()
      if (retry === undefined) return

      const state = this.retryStates.get(retry.element)
      if (state === undefined || state.url !== retry.url || !state.queued) {
        this.scheduleClassificationRetry()
        return
      }

      if (this.getBackgroundImageUrl(retry.element) !== retry.url) {
        state.queued = false
        this.reanalyzeIfUrlChanged(retry.element, retry.url)
        this.scheduleClassificationRetry()
        return
      }

      state.queued = false
      state.inFlight = true
      this.retryInProgress = true
      console.log(`[IMGFILTER] classification retry ${retry.retries + 1}/${MAX_CLASSIFICATION_RETRIES}: ${retry.url}`)
      this._analyzeElement(retry.element, retry.url, retry.retries + 1)
        .finally(() => {
          this.retryInProgress = false
          this.scheduleClassificationRetry()
        })
    }, delay)
  }

  private getRetryState (element: HTMLElement, url: string): ClassificationRetryState {
    const state = this.retryStates.get(element)
    if (state !== undefined && state.url === url) return state

    const nextState: ClassificationRetryState = {
      url,
      retries: 0,
      queued: false,
      inFlight: false,
      exhausted: false
    }
    this.retryStates.set(element, nextState)
    return nextState
  }

  private hasExhaustedRetries (element: HTMLElement, url: string): boolean {
    const state = this.retryStates.get(element)
    if (state === undefined || state.url === url) return state?.exhausted ?? false

    this.retryStates.delete(element)
    return false
  }

  private clearRetryState (element: HTMLElement, url: string): void {
    const state = this.retryStates.get(element)
    if (state?.url === url) this.retryStates.delete(element)
  }

  private reanalyzeIfUrlChanged (element: HTMLElement, analyzedUrl: string): boolean {
    const currentUrl = this.getBackgroundImageUrl(element)
    if (currentUrl === analyzedUrl) return false

    console.log(`[IMGFILTER] image URL changed during classification; reclassifying: ${currentUrl}`)
    if (currentUrl !== '') {
      if (element instanceof HTMLImageElement) {
        this.analyzeImage(element, true)
      } else {
        this.analyzeElement(element, true)
      }
    }

    return true
  }

  private getImageUrl (image: HTMLImageElement): string {
    if (image.currentSrc !== '') return image.currentSrc
    if (image.src !== '') return image.src

    const dataSrc = image.getAttribute('data-src')
    if (dataSrc !== null && dataSrc !== '') return dataSrc

    return image.dataset.src ?? ''
  }

  private getBackgroundImageUrl (element: HTMLElement): string {
    if (element instanceof HTMLImageElement) return this.getImageUrl(element)

    const attributeDataSrc = element.getAttribute('data-src')
    const dataSrc = attributeDataSrc !== null && attributeDataSrc !== ''
      ? attributeDataSrc
      : element.dataset.src ?? ''
    if (dataSrc !== '') return dataSrc

    const backgroundImage = element.style.backgroundImage !== ''
      ? element.style.backgroundImage
      : window.getComputedStyle(element).backgroundImage
    return this.extractBackgroundImageUrl(backgroundImage)
  }

  private extractBackgroundImageUrl (backgroundImage: string): string {
    const match = backgroundImage.match(/url\((?:'|")?(.*?)(?:'|")?\)/)
    return match !== null ? match[1] : ''
  }

  private applyInitialBlur (element: HTMLElement): void {
    if (!DIAGNOSTIC_SWITCHES.cssInjectionAndHiding) return

    element.style.setProperty('filter', 'blur(25px)', 'important')
  }

  private applyFilter (element: HTMLElement, url: string): void {
    if (this.settings.filterEffect === FILTER_EFFECT_BLUR) {
      this.applyBlur(element, url)
      return
    }

    this.hideElement(element, url)
  }

  private applyBlur (element: HTMLElement, url: string): void {
    if (DIAGNOSTIC_SWITCHES.cssInjectionAndHiding) {
      element.style.setProperty('filter', 'blur(25px)', 'important')
    }
    this.showElement(element, url)
  }

  private hideElement (element: HTMLElement, url: string): void {
    if (!DIAGNOSTIC_SWITCHES.cssInjectionAndHiding) return
    if (this.getBackgroundImageUrl(element) !== url) return

    element.style.setProperty('filter', 'blur(100px)', 'important')
    if (element.dataset.nsfwFilterHidden === '1') {
      element.style.setProperty('opacity', '0', 'important')
    } else if (element.style.getPropertyValue('opacity') === '') {
      element.style.setProperty('opacity', '0', 'important')
      element.dataset.nsfwFilterHidden = '1'
    }
    console.log(`[IMGFILTER] image hidden: ${url}`)
  }

  private showElement (element: HTMLElement, url: string): void {
    if (this.getBackgroundImageUrl(element) !== url) return
    if (element instanceof HTMLImageElement && !element.complete) return

    if (DIAGNOSTIC_SWITCHES.cssInjectionAndHiding) {
      if (element.dataset.nsfwFilterStatus !== STATUS_NSFW) {
        element.style.setProperty('filter', 'none', 'important')
      }

      if (element.dataset.nsfwFilterHidden === '1') {
        element.style.removeProperty('opacity')
        delete element.dataset.nsfwFilterHidden
      }
      console.log(`[IMGFILTER] image un-hidden: ${url}`)
    }

    element.dataset.nsfwFilterStatus = STATUS_SFW
  }
}
