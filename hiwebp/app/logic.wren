// HiWebp — image → WebP conversion, driven from Wren.
//
// Wren owns the tool: the settings (quality, lossless, longest side) and their
// persistence, the file count, the conversion state, the progress numbers, the
// result summary, the language and every string on screen. The browser keeps
// what only it can do — the file picker, the decoders (native / HEIC / TIFF /
// PSD / PDF), the canvas, the WebP encoder, the previews, the Blob downloads
// and the ZIP — and reports back through `pageEvent` messages:
//
//   files|count            busy|1|0              progress|done|total
//   done|ok|fail|total     results|ok|fail       added|added|skipped|unsupported
//   cleared                zipstart              zipdone
//   error|code|argument    labels|...   (never: labels come from here)
//
// Wren writes commands into `jobTicket`:
//
//   convert|quality|lossless|maxEnabled|maxSize      clear      zip
//
// and the strings the result cards need into `uiLabels`, so the page never
// invents text of its own.

class Text {
  static lower(text) {
    var out = []
    for (c in text.codePoints) {
      if (c >= 65 && c <= 90) {
        out.add(String.fromCodePoint(c + 32))
      } else {
        out.add(String.fromCodePoint(c))
      }
    }
    return out.join()
  }

  static isSpace(c) {
    return c == 32 || c == 9 || c == 10 || c == 13 || c == 12
  }

  static trim(text) {
    var cps = text.codePoints.toList
    var start = 0
    var end = cps.count - 1
    while (start <= end && isSpace(cps[start])) start = start + 1
    while (end >= start && isSpace(cps[end])) end = end - 1
    if (end < start) return ""
    var out = []
    var index = start
    while (index <= end) {
      out.add(String.fromCodePoint(cps[index]))
      index = index + 1
    }
    return out.join()
  }

  static startsWith(text, prefix) {
    if (prefix.count > text.count) return false
    return text[0...prefix.count] == prefix
  }
}

/// Cuts `text` at the first `count - 1` separators; the last part keeps the rest.
class Parts {
  static of(text, separator, count) {
    var parts = []
    var rest = text
    while (parts.count < count - 1) {
      var index = rest.indexOf(separator)
      if (index == -1) break
      parts.add(rest[0...index])
      if (index + 1 >= rest.count) {
        rest = ""
        break
      }
      rest = rest[(index + 1)..-1]
    }
    parts.add(rest)
    return parts
  }
}

class App {
  construct new() {
    _quality = 85
    _lossless = false
    _maxSizeEnabled = false
    _maxSize = 2048
    _fileCount = 0
    _converting = false
    _okCount = 0
    _failCount = 0
    _hasResults = false
    _panel = "settings"
    _statusKey = "toolbar.addHint"
    _progressKey = "progress.waiting"
    _progressArgs = []
    _locale = "ja"
    _hintTarget = ""
    _preferred = canonical(I18n.locale)
    loadSettings()
    detectLocale()
    refreshToolbar()
    resetProgress()
    UI.set("resultsEmpty", I18n.t("results.empty"))
    UI.hide("langHint")
    UI.hide("progressBox")
    UI.hide("toolbar")
    UI.hide("resultsEmpty")
    UI.hide("localeSignal")
    UI.hide("siteSignal")
    UI.hide("pageEvent")
    UI.hide("jobTicket")
    UI.hide("uiLabels")
    UI.hide("langSheet")
    publishLabels()
  }

  // --- settings --------------------------------------------------------------

  loadSettings() {
    var quality = Num.fromString(Storage.get("quality"))
    if (quality == null) quality = 85
    if (quality < 1) quality = 1
    if (quality > 100) quality = 100
    _quality = quality.round
    _lossless = Storage.get("lossless") == "true"
    _maxSizeEnabled = Storage.get("maxSizeEnabled") == "true"
    var maxSize = Num.fromString(Storage.get("maxSize"))
    if (maxSize == null) maxSize = 2048
    if (maxSize < 1) maxSize = 1
    if (maxSize > 100000) maxSize = 100000
    _maxSize = maxSize.round
    UI.set("quality", _quality)
    UI.set("qualityText", _quality.toString)
    UI.set("lossless", _lossless)
    UI.set("maxSize", _maxSizeEnabled)
    UI.set("maxSizeValue", _maxSize.toString)
  }

  saveSettings() {
    Storage.set("quality", _quality.toString)
    Storage.set("lossless", _lossless.toString)
    Storage.set("maxSizeEnabled", _maxSizeEnabled.toString)
    Storage.set("maxSize", _maxSize.toString)
  }

  qualityChanged() {
    var value = Num.fromString(UI.get("quality"))
    if (value == null) return
    if (value < 1) value = 1
    if (value > 100) value = 100
    _quality = value.round
    UI.set("qualityText", _quality.toString)
    saveSettings()
  }

  losslessChanged() {
    _lossless = UI.get("lossless") == "true"
    saveSettings()
  }

  maxSizeChanged() {
    _maxSizeEnabled = UI.get("maxSize") == "true"
    saveSettings()
  }

  maxSizeValueChanged() {
    var value = Num.fromString(UI.get("maxSizeValue"))
    if (value == null || value < 1 || value > 100000) {
      UI.set("maxSizeValue", _maxSize.toString)
      return
    }
    _maxSize = value.round
    saveSettings()
  }

  panelChanged() {
    var panel = UI.get("panel")
    if (panel == "settings" || panel == "results") _panel = panel
  }

  // --- language --------------------------------------------------------------

  canonical(locale) {
    if (locale == null) return ""
    var text = Text.lower(Text.trim(locale))
    if (text == "ja" || Text.startsWith(text, "ja-")) return "ja"
    if (text == "en" || Text.startsWith(text, "en-")) return "en"
    if (text == "ko-kp" || Text.startsWith(text, "ko-kp-")) return "ko-KP"
    if (text == "ko" || Text.startsWith(text, "ko-")) return "ko"
    if (text == "zh-tw" || text == "zh-hk" || text == "zh-mo" || Text.startsWith(text, "zh-hant")) return "zh-TW"
    if (text == "zh" || Text.startsWith(text, "zh-")) return "zh-CN"
    return ""
  }

  queryLocale() {
    var query = Location.search()
    if (query == "") return ""
    if (Text.startsWith(query, "?")) query = query[1..-1]
    for (part in query.split("&")) {
      var pair = part.split("=")
      if (pair.count >= 2 && pair[0] == "lang") return pair[1]
    }
    return ""
  }

  detectLocale() {
    var target = canonical(queryLocale())
    if (target == "") target = preferredLocale()
    if (target == "") target = "ja"
    applyLocale(target)
  }

  preferredLocale() {
    var target = canonical(Storage.get("locale"))
    if (target == "") target = _preferred
    return target
  }

  applyLocale(locale) {
    _locale = locale
    I18n.setLocale(locale)
    refreshLanguageUi()
    refreshToolbar()
    refreshProgress()
    refreshResultsSummary()
    UI.set("resultsEmpty", I18n.t("results.empty"))
    publishLabels()
  }

  /// Fills the %s placeholders of a pattern left to right (String.split keeps
  /// the untouched placeholders when fewer arguments are supplied).
  messageOf(key, arguments) {
    var parts = I18n.t(key).split("\%s")
    if (parts.count == 1) return parts[0]
    var out = [parts[0]]
    var index = 1
    while (index < parts.count) {
      if (index - 1 < arguments.count) {
        out.add(arguments[index - 1])
      } else {
        out.add("\%s")
      }
      out.add(parts[index])
      index = index + 1
    }
    return out.join()
  }

  textOf(key, argument) {
    if (argument == null) return I18n.t(key)
    return messageOf(key, [argument.toString])
  }

  groupOf(number) {
    var text = number.toString
    var negative = Text.startsWith(text, "-")
    if (negative) text = text[1..-1]
    var out = []
    var total = text.count
    var index = 0
    for (character in text) {
      out.add(character)
      index = index + 1
      var remaining = total - index
      if (remaining > 0 && remaining % 3 == 0) out.add(",")
    }
    var result = out.join()
    if (negative) result = "-" + result
    return result
  }

  fixed(value) {
    var rounded = (value * 10).round / 10
    var text = rounded.toString
    if (!text.contains(".")) text = "%(text).0"
    return text
  }

  languageName(locale) {
    if (locale == "en") return "English"
    if (locale == "ko") return "한국어"
    if (locale == "ko-KP") return "조선어"
    if (locale == "zh-CN") return "简体中文"
    if (locale == "zh-TW") return "繁體中文"
    return "日本語"
  }

  languageInvite(locale) {
    var name = languageName(locale)
    if (locale == "en") return "Available in %(name)"
    if (locale == "ko") return "%(name)로 사용할 수 있습니다"
    if (locale == "ko-KP") return "%(name)로 사용할수 있습니다"
    if (locale == "zh-CN") return "%(name)可用"
    if (locale == "zh-TW") return "可使用%(name)"
    return "%(name)で使用できます"
  }

  languageAction(locale) {
    var name = languageName(locale)
    if (locale == "en") return "Switch to %(name)"
    if (locale == "ko") return "%(name)로 전환"
    if (locale == "ko-KP") return "%(name)로 전환"
    if (locale == "zh-CN") return "切换到%(name)"
    if (locale == "zh-TW") return "切換至%(name)"
    return "%(name)に切り替える"
  }

  refreshLanguageUi() {
    var preferred = preferredLocale()
    if (preferred != "" && preferred != _locale) {
      _hintTarget = preferred
      UI.set("langHintText", languageInvite(preferred))
      UI.set("langHintSwitch", languageAction(preferred))
      UI.show("langHint")
    } else {
      _hintTarget = ""
      UI.hide("langHint")
    }
    markLanguage(_locale)
  }

  markLanguage(locale) {
    var rows = [
      ["langRowJa", "lang.nameJa", "ja"],
      ["langRowEn", "lang.nameEn", "en"],
      ["langRowKo", "lang.nameKo", "ko"],
      ["langRowKp", "lang.nameKoKp", "ko-KP"],
      ["langRowZhCn", "lang.nameZhCn", "zh-CN"],
      ["langRowZhTw", "lang.nameZhTw", "zh-TW"]
    ]
    for (row in rows) {
      var label = I18n.t(row[1])
      if (row[2] == locale) label = "✓ " + label
      UI.set(row[0], label)
    }
  }

  chooseLocale(locale) {
    var target = canonical(locale)
    if (target == "") return
    Storage.set("locale", target)
    applyLocale(target)
    UI.set("langOpen", false)
  }

  usePreferredLanguage() {
    if (_hintTarget == "") return
    chooseLocale(_hintTarget)
  }

  closeLanguages() {
    UI.set("langOpen", false)
  }

  langSheetChanged() {}

  langJa() { chooseLocale("ja") }
  langEn() { chooseLocale("en") }
  langKo() { chooseLocale("ko") }
  langKp() { chooseLocale("ko-KP") }
  langZhCn() { chooseLocale("zh-CN") }
  langZhTw() { chooseLocale("zh-TW") }

  siteSignalChanged() {
    var locale = canonical(UI.get("siteSignal"))
    if (locale == "") return
    _preferred = locale
    refreshLanguageUi()
  }

  localeSignalChanged() {
    if (queryLocale() != "") return
    var locale = canonical(UI.get("localeSignal"))
    if (locale == "") return
    Storage.set("locale", locale)
    applyLocale(locale)
  }

  /// The result cards are drawn by the page (previews and Blob downloads live
  /// there), so it receives the few strings it needs from this catalog: the card
  /// labels and the message of every error a single image can hit.
  publishLabels() {
    var fields = [
      I18n.t("action.save"),
      I18n.t("labels.failed"),
      I18n.t("labels.shrink"),
      I18n.t("labels.grow"),
      I18n.t("labels.neutral"),
      I18n.t("labels.dimensionUnknown"),
      I18n.t("labels.saveAs")
    ]
    var codes = [
      "notFile", "fileTooLarge", "invalidImageSize", "tooManyPixels", "canvasCreationFailed",
      "canvasContextFailed", "imageElementFailed", "browserLoadFailed", "tiffNoImages",
      "tiffInvalidData", "heifInitFailed", "heifNoImages", "heifDecodeFailed",
      "psdCompositeFailed", "pdfNoPages", "encoderInvalid", "originalCanvasContextFailed",
      "unknownError"
    ]
    var pairs = []
    for (code in codes) {
      var key = "error.%(code)"
      var text = I18n.t(key)
      pairs.add("%(code)=%(text)")
    }
    UI.set("uiLabels", fields.join("|") + "|" + pairs.join(";;"))
  }

  // --- toolbar / progress / results ------------------------------------------

  refreshToolbar() {
    UI.set("fileCount", textOf("toolbar.count", groupOf(_fileCount)))
    UI.set("toolbarStatus", I18n.t(_fileCount > 0 ? "toolbar.ready" : "toolbar.addHint"))
    if (_fileCount > 0) {
      UI.show("toolbar")
    } else {
      UI.hide("toolbar")
    }
  }

  setBusy(busy) {
    _converting = busy
    DOM.setAttr("convert", "disabled", busy || _fileCount == 0)
    DOM.setAttr("clearFiles", "disabled", busy)
    DOM.setAttr("zipAll", "disabled", busy || !_hasResults)
  }

  resetProgress() {
    _progressKey = "progress.waiting"
    _progressArgs = []
    UI.set("progress", 0)
    UI.set("progressPercent", "0\%")
    UI.hide("progressBox")
    refreshProgress()
  }

  refreshProgress() {
    UI.set("progressLabel", messageOf(_progressKey, _progressArgs))
  }

  setProgress(done, total) {
    var ratio = 0
    if (total > 0) ratio = done / total
    var percentValue = (ratio * 100).round
    UI.set("progress", ratio)
    UI.set("progressPercent", "%(percentValue)\%")
    _progressKey = "progress.processing"
    _progressArgs = [done.toString, total.toString]
    refreshProgress()
  }

  refreshResultsSummary() {
    if (!_hasResults) {
      UI.set("resultsSummary", "")
      UI.show("resultsEmpty")
      DOM.setAttr("zipAll", "disabled", true)
      return
    }
    UI.hide("resultsEmpty")
    UI.set("resultsSummary", messageOf("progress.successFail", [groupOf(_okCount), groupOf(_failCount)]))
    DOM.setAttr("zipAll", "disabled", _converting || _okCount == 0)
  }

  // --- actions ---------------------------------------------------------------

  convert() {
    if (_converting) return
    if (_fileCount == 0) {
      var title = I18n.t("dialog.noFiles")
      var detail = I18n.t("dialog.addFilesFirst")
      UI.alert("%(title)\n%(detail)")
      return
    }
    _okCount = 0
    _failCount = 0
    _hasResults = false
    _progressKey = "progress.starting"
    _progressArgs = []
    refreshProgress()
    UI.show("progressBox")
    UI.set("progress", 0)
    UI.set("progressPercent", "0\%")
    setBusy(true)
    refreshResultsSummary()
    UI.set("jobTicket", "convert|%(_quality)|%(_lossless)|%(_maxSizeEnabled)|%(_maxSize)")
    UI.toast(I18n.t("announce.conversionStarted"))
  }

  clearFiles() {
    UI.set("jobTicket", "clear")
  }

  saveZip() {
    if (!_hasResults || _okCount == 0) {
      var title = I18n.t("dialog.saveableResults")
      var detail = I18n.t("dialog.completeConversionFirst")
      UI.alert("%(title)\n%(detail)")
      return
    }
    UI.set("jobTicket", "zip")
  }

  // --- messages from the page ------------------------------------------------

  pageEventChanged() {
    var value = UI.get("pageEvent")
    if (value == "") return
    var parts = Parts.of(value, "|", 6)
    var kind = parts[0]

    if (kind == "files") {
      if (parts.count >= 2 && Num.fromString(parts[1]) != null) _fileCount = Num.fromString(parts[1]).round
      refreshToolbar()
      setBusy(_converting)
      return
    }
    if (kind == "busy") {
      var busy = parts.count >= 2 && parts[1] == "1"
      setBusy(busy)
      if (!busy) UI.hide("progressBox")
      return
    }
    if (kind == "progress") {
      var done = 0
      var total = 0
      if (parts.count >= 3) {
        var parsedDone = Num.fromString(parts[1])
        var parsedTotal = Num.fromString(parts[2])
        if (parsedDone != null) done = parsedDone.round
        if (parsedTotal != null) total = parsedTotal.round
      }
      UI.show("progressBox")
      setProgress(done, total)
      return
    }
    if (kind == "done") {
      var ok = 0
      var fail = 0
      if (parts.count >= 3) {
        var parsedOk = Num.fromString(parts[1])
        var parsedFail = Num.fromString(parts[2])
        if (parsedOk != null) ok = parsedOk.round
        if (parsedFail != null) fail = parsedFail.round
      }
      // The counts in the results summary come from the page's `results`
      // message (it sees every card); this one only closes the progress and
      // announces this batch, like the original did.
      UI.set("progress", 1)
      UI.set("progressPercent", "100\%")
      if (fail > 0) {
        _progressKey = "progress.successFail"
        _progressArgs = [ok.toString, fail.toString]
      } else {
        _progressKey = "progress.completed"
        _progressArgs = []
      }
      refreshProgress()
      if (fail > 0) {
        UI.toast(messageOf("announce.someFailed", [ok.toString, fail.toString]))
      } else {
        UI.toast(messageOf("announce.allSuccess", [ok.toString]))
      }
      return
    }
    if (kind == "results") {
      var ok = 0
      var fail = 0
      if (parts.count >= 3) {
        var parsedOk = Num.fromString(parts[1])
        var parsedFail = Num.fromString(parts[2])
        if (parsedOk != null) ok = parsedOk.round
        if (parsedFail != null) fail = parsedFail.round
      }
      _okCount = ok
      _failCount = fail
      _hasResults = ok + fail > 0
      refreshResultsSummary()
      return
    }
    if (kind == "added") {
      var added = 0
      var skipped = 0
      if (parts.count >= 2) {
        var parsedAdded = Num.fromString(parts[1])
        if (parsedAdded != null) added = parsedAdded.round
      }
      if (parts.count >= 3) {
        var parsedSkipped = Num.fromString(parts[2])
        if (parsedSkipped != null) skipped = parsedSkipped.round
      }
      if (added == 0) {
        if (skipped > 0) {
          UI.toast(messageOf("announce.unsupportedSkipped", [skipped.toString]))
        } else {
          UI.toast(I18n.t("announce.noNewFiles"))
        }
      } else if (skipped > 0) {
        UI.toast(messageOf("announce.addedSkipped", [added.toString, skipped.toString]))
      } else {
        UI.toast(messageOf("announce.added", [added.toString]))
      }
      return
    }
    if (kind == "cleared") {
      _fileCount = 0
      _okCount = 0
      _failCount = 0
      _hasResults = false
      resetProgress()
      refreshToolbar()
      refreshResultsSummary()
      setBusy(false)
      UI.set("panel", "settings")
      UI.toast(I18n.t("announce.filesCleared"))
      return
    }
    if (kind == "zipstart") {
      UI.toast(I18n.t("announce.creatingZip"))
      return
    }
    if (kind == "zipdone") {
      UI.toast(I18n.t("announce.zipCreated"))
      return
    }
    if (kind == "error") {
      var code = ""
      var argument = ""
      if (parts.count >= 2) code = parts[1]
      if (parts.count >= 3) argument = parts[2]
      var message = I18n.t("error.unknownError")
      var key = "error.%(code)"
      if (code != "" && I18n.has(key)) message = I18n.t(key)
      if (argument != "") message = message.replace("\%s", argument)
      var title = I18n.t("dialog.errorTitle")
      UI.alert("%(title)\n%(message)")
    }
  }
}
