import AVFoundation
import Foundation
import Speech

// 100% on-device macOS Speech Recognition helper for Counsel OS.
// Guarantees `requiresOnDeviceRecognition = true` so privileged legal voice dictation
// NEVER leaves the lawyer's Mac. Exits cleanly on "stop" or stdin EOF (zero orphans).

struct VoiceEvent: Encodable {
    let type: String
    let text: String?
    let message: String?
    let available: Bool?
    let onDevice: Bool?
    let locale: String?
}

func emit(_ event: VoiceEvent) {
    let encoder = JSONEncoder()
    if let data = try? encoder.encode(event), let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

let locale = Locale.current
let checkMode = CommandLine.arguments.contains("--check")

if checkMode {
    let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    let onDevice = recognizer?.supportsOnDeviceRecognition ?? false
    let available = (recognizer?.isAvailable ?? false) && onDevice
    emit(VoiceEvent(
        type: "status",
        text: nil,
        message: available
            ? "On-device macOS Speech Recognition ready."
            : "Enable Dictation in macOS Keyboard Settings to use 100% on-device voice.",
        available: available,
        onDevice: onDevice,
        locale: recognizer?.locale.identifier ?? locale.identifier
    ))
    exit(0)
}

signal(SIGINT) { _ in exit(0) }
signal(SIGTERM) { _ in exit(0) }

let stateLock = NSLock()
var audioEngineRef: AVAudioEngine? = nil
var requestRef: SFSpeechAudioBufferRecognitionRequest? = nil
var latestText = ""
var stopping = false
var finished = false

func emitFinalAndExit() {
    stateLock.lock()
    if finished {
        stateLock.unlock()
        return
    }
    finished = true
    let finalText = latestText
    let engine = audioEngineRef
    stateLock.unlock()

    if let engine = engine, engine.isRunning {
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
    }
    emit(VoiceEvent(type: "final", text: finalText, message: nil, available: nil, onDevice: true, locale: nil))
    exit(0)
}

/// M1: Gracefully end audio and allow up to 400ms for Apple's on-device recognizer
/// to flush the last trailing words via `result.isFinal` before emitting final & exiting.
func requestGracefulStop() {
    stateLock.lock()
    if stopping || finished {
        stateLock.unlock()
        return
    }
    stopping = true
    let engine = audioEngineRef
    let req = requestRef
    stateLock.unlock()

    if let engine = engine, engine.isRunning {
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
    }
    if let req = req {
        req.endAudio()
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.4) {
            emitFinalAndExit()
        }
    } else {
        // Parent closed stdin or sent "stop" before audio started (e.g. during permission prompt — M8)
        exit(0)
    }
}

// M8: Start watching stdin FIRST — before permission prompts — so closing the app
// while a system permission dialog is open immediately exits the helper with zero orphans.
DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine(strippingNewline: true) {
        if line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "stop" {
            requestGracefulStop()
            return
        }
    }
    requestGracefulStop()
}

guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")) else {
    emit(VoiceEvent(type: "error", text: nil, message: "Speech recognizer is unavailable for this locale.", available: false, onDevice: false, locale: locale.identifier))
    exit(1)
}

guard recognizer.supportsOnDeviceRecognition else {
    emit(VoiceEvent(
        type: "error",
        text: nil,
        message: "On-device speech recognition is not enabled on this Mac. Enable Dictation in System Settings > Keyboard so voice stays 100% local.",
        available: false,
        onDevice: false,
        locale: recognizer.locale.identifier
    ))
    exit(1)
}

let sem = DispatchSemaphore(value: 0)
var speechAuth = SFSpeechRecognizerAuthorizationStatus.notDetermined
SFSpeechRecognizer.requestAuthorization { status in
    speechAuth = status
    sem.signal()
}
sem.wait()

guard speechAuth == .authorized else {
    emit(VoiceEvent(
        type: "error",
        text: nil,
        message: "Speech Recognition permission was denied. Enable Counsel OS in System Settings > Privacy & Security > Speech Recognition.",
        available: false,
        onDevice: true,
        locale: recognizer.locale.identifier
    ))
    exit(1)
}

let micSem = DispatchSemaphore(value: 0)
var micGranted = false
AVCaptureDevice.requestAccess(for: .audio) { granted in
    micGranted = granted
    micSem.signal()
}
micSem.wait()

guard micGranted else {
    emit(VoiceEvent(
        type: "error",
        text: nil,
        message: "Microphone permission was denied. Enable Counsel OS in System Settings > Privacy & Security > Microphone.",
        available: false,
        onDevice: true,
        locale: recognizer.locale.identifier
    ))
    exit(1)
}

let audioEngine = AVAudioEngine()
let request = SFSpeechAudioBufferRecognitionRequest()
request.shouldReportPartialResults = true
// HARD PRIVACY INVARIANT: never route legal dictation to cloud speech servers!
request.requiresOnDeviceRecognition = true

let inputNode = audioEngine.inputNode
let recordingFormat = inputNode.outputFormat(forBus: 0)

// M9: Guard against Macs with no audio input device (zero sample rate / channel count throws uncaught ObjC exception)
guard recordingFormat.sampleRate > 0 && recordingFormat.channelCount > 0 else {
    emit(VoiceEvent(
        type: "error",
        text: nil,
        message: "No active microphone input device was detected on this Mac.",
        available: false,
        onDevice: true,
        locale: recognizer.locale.identifier
    ))
    exit(1)
}

stateLock.lock()
if stopping || finished {
    stateLock.unlock()
    exit(0)
}
audioEngineRef = audioEngine
requestRef = request
stateLock.unlock()

inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { buffer, _ in
    request.append(buffer)
}

audioEngine.prepare()
do {
    try audioEngine.start()
} catch {
    emit(VoiceEvent(type: "error", text: nil, message: "Could not start microphone: \(error.localizedDescription)", available: nil, onDevice: true, locale: nil))
    exit(1)
}

emit(VoiceEvent(type: "ready", text: nil, message: nil, available: true, onDevice: true, locale: recognizer.locale.identifier))

let task = recognizer.recognitionTask(with: request) { result, error in
    if let result = result {
        let text = result.bestTranscription.formattedString
        stateLock.lock()
        latestText = text
        stateLock.unlock()
        if result.isFinal {
            emitFinalAndExit()
        } else {
            emit(VoiceEvent(type: "partial", text: text, message: nil, available: nil, onDevice: true, locale: nil))
        }
    }
    if let error = error {
        stateLock.lock()
        let isStoppingOrDone = stopping || finished
        stateLock.unlock()
        if isStoppingOrDone {
            emitFinalAndExit()
        } else {
            emit(VoiceEvent(type: "error", text: nil, message: error.localizedDescription, available: nil, onDevice: true, locale: nil))
            emitFinalAndExit()
        }
    }
}
_ = task

RunLoop.main.run()
