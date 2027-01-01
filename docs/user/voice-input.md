# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech. On iPhone, **Engine on this device** can switch to NVIDIA's Parakeet, a one-time download of about 600 MB that works on iOS 18+ and recognizes 25 European languages. Delete it there to free the space.
- **Connected environment**. Select the machine and download a model there. Audio goes only to that host, which can save a recording for diagnosis when its transcript looks incomplete or empty. It keeps the ten most recent. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Listen to a reply on mobile

Press the speaker button under a finished reply to start or stop playback. Without a provider in **Settings → Voice → Read aloud**, the computer running T3 Code reads the reply. It uses ElevenLabs if that computer has an ElevenLabs API key, so each reply you play goes to ElevenLabs. Otherwise it uses Kokoro, an open-source speech model of about 130 MB that it downloads on first use (macOS, Windows x64 and Linux with glibc).

Code blocks are skipped. Playback stops when you leave the thread, start dictation or play other media. On iPhone it keeps going with the screen locked. See [Read replies aloud](./composer.md#read-replies-aloud) for other voices.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
