// NaeJS — JavaScript minify / format / obfuscate / unused-code removal, in Wren.
//
// Wren owns the tool: the mode, every option (indent, obfuscation, unused code
// removal), the persisted settings, the file name and its handle state, the
// byte / reduction / timing arithmetic, the warning count, every string on
// screen, and the copy, download and save actions.
//
// The engines stay where they were: Terser (compress and unused-code removal),
// JavaScript Obfuscator and js-beautify are the exact libraries, versions and
// options the original tool used, so the output does not change. They run in
// the page behind a small bridge: Wren writes a ticket
// (`seq|mode|indent|obfuscate|removeUnused`) into a hidden field, the page reads
// the source straight from the input field, and hands the result back in
// `seq|begin` / `seq|data|<chunk>` / `seq|end|inputBytes|ms|engine|warnings`
// messages which this program assembles. Everything the user sees is decided
// here.

class Text {
  /// ASCII lower-case (Wren has no built-in case conversion).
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

  /// True when the text is empty or only whitespace; streams the code points so
  /// a large document costs one pass and no allocation.
  static isBlank(text) {
    for (c in text.codePoints) {
      if (!isSpace(c)) return false
    }
    return true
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
    _mode = "compress"
    _lastResult = ""
    _fileName = ""
    _hasHandle = false
    _processed = false
    _processing = false
    _seq = 0
    _buffer = ""
    _originalBytes = 0
    _outputBytes = 0
    _reduction = 0
    _elapsed = 0
    _warningCount = 0
    _engine = ""
    _statusKey = "status.inputEmpty"
    _statusArg = ""
    _hintTarget = ""
    _locale = "ja"
    _preferred = canonical(I18n.locale)
    loadSettings()
    detectLocale()
    setFileText()
    setMetaText()
    refreshStatus()
    UI.hide("fileSignal")
    UI.hide("localeSignal")
    UI.hide("siteSignal")
    UI.hide("pageEvent")
    UI.hide("jobTicket")
    UI.hide("jobReply")
    UI.hide("langSheet")
  }

  // --- startup ---------------------------------------------------------------

  loadSettings() {
    var indent = Storage.get("indent")
    if (indent != "4") indent = "2"
    UI.set("indent", indent)
    UI.set("obfuscate", Storage.get("obfuscate") == "true")
    UI.set("removeUnused", Storage.get("removeUnused") == "true")
  }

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

  /// URL (?lang=) -> saved setting -> browser language -> Japanese.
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
    refreshTexts()
    refreshLanguageUi()
  }

  // --- text ------------------------------------------------------------------

  textOf(key, argument) {
    var pattern = I18n.t(key)
    if (argument == null) return pattern
    return pattern.replace("\%s", argument.toString)
  }

  refreshStatus() {
    UI.set("status", textOf(_statusKey, _statusArg))
  }

  setStatus(key) {
    _statusKey = key
    _statusArg = ""
    refreshStatus()
  }

  setStatusArg(key, argument) {
    _statusKey = key
    _statusArg = argument
    refreshStatus()
  }

  setFileText() {
    if (_fileName == "") {
      UI.set("fileStatus", I18n.t("file.none"))
    } else {
      UI.set("fileStatus", textOf("file.editing", _fileName))
    }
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

  setMetaText() {
    if (!_processed) {
      UI.set("resultMeta", I18n.t("result.notProcessed"))
      return
    }
    var modeLabel = I18n.t(_mode == "compress" ? "meta.modeCompress" : "meta.modeFormat")
    var from = textOf("meta.size", groupOf(_originalBytes))
    var to = textOf("meta.size", groupOf(_outputBytes))
    var extra = ""
    if (_mode == "compress") extra = " / " + textOf("meta.reduction", fixed(_reduction))
    var timing = " / " + textOf("meta.time", fixed(_elapsed))
    var engine = ""
    if (_engine != "") engine = " / " + _engine
    var warn = ""
    if (_warningCount > 0) warn = " / " + textOf("meta.warning", groupOf(_warningCount))
    UI.set("resultMeta", "%(modeLabel): %(from) → %(to)%(extra)%(timing)%(engine)%(warn)")
  }

  refreshTexts() {
    setFileText()
    setMetaText()
    refreshStatus()
  }

  // --- language (the original page-per-language way) --------------------------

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

  /// The site-wide language (`selectedLang`) arrives on every load, even when the
  /// page itself was opened with ?lang=. It is the visitor's preference: it does
  /// not change the page, it decides whether the hint strip offers it.
  siteSignalChanged() {
    var locale = canonical(UI.get("siteSignal"))
    if (locale == "") return
    _preferred = locale
    refreshLanguageUi()
  }

  /// The site-wide language choice (`selectedLang`) arrives from the page.
  localeSignalChanged() {
    if (queryLocale() != "") return
    var locale = canonical(UI.get("localeSignal"))
    if (locale == "") return
    Storage.set("locale", locale)
    applyLocale(locale)
  }

  // --- settings --------------------------------------------------------------

  indentChanged() {
    var indent = UI.get("indent")
    if (indent != "4") indent = "2"
    Storage.set("indent", indent)
    if (_mode == "format") process()
    setStatusArg("settings.indentChanged", indent)
  }

  obfuscateChanged() {
    var enabled = UI.get("obfuscate") == "true"
    Storage.set("obfuscate", enabled.toString)
    process()
    if (enabled) {
      setStatus("settings.obfOn")
    } else {
      setStatus("settings.obfOff")
    }
  }

  removeUnusedChanged() {
    var enabled = UI.get("removeUnused") == "true"
    Storage.set("removeUnused", enabled.toString)
    process()
    if (enabled) {
      setStatus("settings.unusedOn")
      UI.toast(I18n.t("settings.unusedWarning"))
    } else {
      setStatus("settings.unusedOff")
    }
  }

  modeChanged() {
    var mode = UI.get("mode")
    if (mode != "compress" && mode != "format") return
    _mode = mode
    process()
  }

  inputChanged() {
    process()
  }

  // --- processing ------------------------------------------------------------

  /// Hands the current mode and options to the page, which runs the engine and
  /// calls back through `jobReplyChanged`.
  process() {
    var source = UI.get("jsInput")
    if (Text.isBlank(source)) {
      clearOutput()
      setStatus("status.inputEmpty")
      return
    }
    var mode = UI.get("mode")
    if (mode == "compress" || mode == "format") _mode = mode
    var indent = 2
    if (UI.get("indent") == "4") indent = 4
    var obfuscate = UI.get("obfuscate") == "true"
    var removeUnused = UI.get("removeUnused") == "true"

    _seq = _seq + 1
    _buffer = ""
    _processing = true
    setStatus("status.processing")
    refreshButtons()
    UI.set("jobTicket", "%(_seq)|%(_mode)|%(indent)|%(obfuscate)|%(removeUnused)")
  }

  /// `seq|begin` -> `seq|data|<chunk>` ... -> `seq|end|<inputBytes>|<ms>|<engine>`
  /// or `seq|error|<message>`.
  jobReplyChanged() {
    var message = UI.get("jobReply")
    if (message == "") return
    var head = Parts.of(message, "|", 3)
    if (head.count < 2) return
    var seq = Num.fromString(head[0])
    if (seq != _seq) return
    var kind = head[1]
    if (kind == "begin") {
      _buffer = ""
      return
    }
    if (kind == "data") {
      if (head.count >= 3) _buffer = _buffer + head[2]
      return
    }
    if (kind == "end") {
      var info = Parts.of(head[2], "|", 4)
      var inputBytes = 0
      var elapsed = 0
      var engine = ""
      var warnings = 0
      if (info.count >= 1) {
        var parsedBytes = Num.fromString(info[0])
        if (parsedBytes != null) inputBytes = parsedBytes
      }
      if (info.count >= 2) {
        var parsedTime = Num.fromString(info[1])
        if (parsedTime != null) elapsed = parsedTime
      }
      if (info.count >= 3) engine = info[2]
      if (info.count >= 4) {
        var parsedWarnings = Num.fromString(info[3])
        if (parsedWarnings != null) warnings = parsedWarnings
      }
      finish(inputBytes, elapsed, engine, warnings)
      return
    }
    if (kind == "error") {
      var reason = ""
      if (head.count >= 3) reason = head[2]
      fail(reason)
    }
  }

  finish(inputBytes, elapsed, engine, warnings) {
    var output = _buffer
    _lastResult = output
    _engine = engine
    _elapsed = elapsed
    _warningCount = warnings
    _processed = true
    _processing = false
    if (inputBytes > 0) _originalBytes = inputBytes
    _outputBytes = output.bytes.count
    _reduction = 0
    if (_originalBytes > 0) _reduction = ((_originalBytes - _outputBytes) / _originalBytes) * 100
    UI.set("jsOutput", output)
    setMetaText()
    if (_mode == "compress") {
      if (UI.get("obfuscate") == "true") {
        setStatus("status.obfuscated")
      } else {
        setStatus("status.compressed")
      }
    } else {
      setStatus("status.formatted")
    }
    refreshButtons()
  }

  fail(reason) {
    _buffer = ""
    _lastResult = ""
    _processed = false
    _processing = false
    UI.set("jsOutput", "")
    UI.set("resultMeta", I18n.t("status.failed"))
    var failure = I18n.t("status.failed")
    if (reason == "") {
      UI.set("status", failure)
    } else {
      UI.set("status", "%(failure) %(reason)")
    }
    _statusKey = "status.failed"
    _statusArg = ""
    refreshButtons()
    UI.toast(I18n.t("status.failed"))
  }

  clearInput() {
    _fileName = ""
    _hasHandle = false
    UI.set("jsInput", "")
    UI.set("fileSignal", "")
    clearOutput()
    setFileText()
    setStatus("status.inputEmpty")
  }

  clearOutput() {
    _lastResult = ""
    _buffer = ""
    _processed = false
    _processing = false
    _originalBytes = 0
    _outputBytes = 0
    _reduction = 0
    _elapsed = 0
    _warningCount = 0
    _engine = ""
    UI.set("jsOutput", "")
    setMetaText()
    refreshButtons()
  }

  refreshButtons() {
    var ready = _lastResult.count > 0 && !_processing
    DOM.setAttr("copyResult", "disabled", !ready)
    DOM.setAttr("downloadResult", "disabled", !ready)
    DOM.setAttr("saveResult", "disabled", !(_hasHandle && ready))
  }

  // --- the opened file (the handle lives in the page) -------------------------

  /// `name|handle` — the page reports the file it opened and whether it can be
  /// written back (File System Access API), which is what enables 保存.
  fileSignalChanged() {
    var value = UI.get("fileSignal")
    if (value == "") return
    var parts = Parts.of(value, "|", 2)
    var name = parts[0]
    _hasHandle = parts.count >= 2 && parts[1] == "1"
    _fileName = name
    setFileText()
    if (name != "") UI.toast(textOf("toast.fileLoaded", name))
    refreshButtons()
  }

  /// Events from the page: `input` (the editor changed), `loaded|name|handle`,
  /// `updated|name`, `saved|name`, `saveerr`, `nohandle`, `nothing`, `readerr`,
  /// `notjs`.
  pageEventChanged() {
    var value = UI.get("pageEvent")
    if (value == "") return
    var parts = Parts.of(value, "|", 3)
    var kind = parts[0]
    var argument = ""
    if (parts.count >= 2) argument = parts[1]
    if (kind == "input") {
      // The page reports every keystroke in the editor (and its own writes into
      // the field), so the tool updates in realtime like the original.
      inputChanged()
      return
    }
    if (kind == "loaded") {
      _fileName = argument
      _hasHandle = parts.count >= 3 && parts[2] == "1"
      setFileText()
      setStatusArg("toast.fileLoaded", argument)
      refreshButtons()
      return
    }
    if (kind == "updated") {
      _fileName = argument
      setFileText()
      setStatusArg("toast.fileUpdated", argument)
      UI.toast(textOf("toast.fileUpdated", argument))
      return
    }
    if (kind == "saved") {
      setStatusArg("toast.saved", argument)
      UI.toast(textOf("toast.saved", argument))
      return
    }
    if (kind == "saveerr") {
      setStatus("toast.saveFailed")
      UI.toast(I18n.t("toast.saveFailed"))
      return
    }
    if (kind == "nohandle") {
      setStatus("toast.noHandle")
      UI.toast(I18n.t("toast.noHandle"))
      return
    }
    if (kind == "nothing") {
      setStatus("toast.nothingToSave")
      UI.toast(I18n.t("toast.nothingToSave"))
      return
    }
    if (kind == "readerr") {
      setStatus("toast.readFailed")
      UI.toast(I18n.t("toast.readFailed"))
      return
    }
    if (kind == "notjs") {
      setStatus("toast.notJs")
      UI.toast(I18n.t("toast.notJs"))
    }
  }

  /// The file picker belongs to the page (a browser API); this handler exists so
  /// pressing the button is a normal, handled click and the page's own listener
  /// opens the picker.
  openFile() {}

  /// 保存 writes the result back into the opened file — again a page job.
  saveResult() {}

  // --- result actions --------------------------------------------------------

  copyResult() {
    if (_lastResult.count == 0) {
      setStatus("status.inputEmpty")
      return
    }
    Clipboard.writeText(_lastResult, "onCopied", "onCopyFailed")
  }

  onCopied() {
    UI.toast(I18n.t("toast.copied"))
    setStatus("toast.copied")
  }

  onCopyFailed(reason) {
    UI.toast(I18n.t("toast.copyFailed"))
    setStatus("toast.copyFailed")
  }

  downloadResult() {
    if (_lastResult.count == 0) {
      setStatus("status.inputEmpty")
      return
    }
    // The old tool kept a .js file name as it was and used script.js otherwise.
    var base = "script"
    if (_fileName != "") {
      var dot = _fileName.indexOf(".")
      if (dot >= 0) {
        var extension = Text.lower(_fileName[(dot + 1)..-1])
        if (extension == "js" || extension == "mjs") {
          base = _fileName[0...dot]
        }
      }
    }
    var name = "%(base).%(_mode).js"
    Download.saveText(name, _lastResult, "text/javascript;charset=utf-8")
    UI.toast(I18n.t("toast.downloaded"))
    setStatus("toast.downloaded")
  }
}
