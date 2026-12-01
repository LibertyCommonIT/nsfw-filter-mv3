import { DIAGNOSTIC_SWITCHES } from '../../utils/diagnosticSwitches'
import { PredictionRequest } from '../../utils/messages'

import { Filter } from './Filter'

const FILTER_EFFECT_BLUR = 'blur' as const
const FILTER_EFFECT_HIDE = 'hide' as const
const STATUS_PROCESSING = 'processing'
const STATUS_NSFW = 'nsfw'
const STATUS_SFW = 'sfw'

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

  constructor () {
    super()
    this.MIN_IMAGE_SIZE = 41

    this.settings = { filterEffect: 'hide' }
  }

  public setSettings (settings: imageFilterSettingsType): void {
    this.settings = settings
  }

  public analyzeImage (image: HTMLImageElement, srcAttribute: boolean = false): void {
    const url = this.getImageUrl(image)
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

  private _analyzeElement (element: HTMLElement, url: string): void {
    this.applyInitialBlur(element)

    console.log(`[IMGFILTER] image enqueued: ${url}`)
    console.log(`[IMGFILTER] classification started: ${url}`)
    const request = new PredictionRequest(url)
    this.requestToAnalyzeImage(request)
      .then(({ result, message }) => {
        if (message.includes('error: ')) {
          console.log(`[IMGFILTER] classification errored (${message}): ${url}`)
          this.reanalyzeIfUrlChanged(element, url)
          return
        }

        console.log(`[IMGFILTER] classification finished (${result ? 'NSFW' : 'SFW'}): ${url}`)
        if (this.reanalyzeIfUrlChanged(element, url)) return

        if (result) {
          element.dataset.nsfwFilterStatus = 'nsfw'
          this.applyFilter(element, url)
          this.blockedItems++
        } else {
          this.showElement(element, url)
        }
      }).catch((error: Error) => {
        console.log(`[IMGFILTER] classification errored (${error.message}): ${url}`)
        this.reanalyzeIfUrlChanged(element, url)
      })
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
