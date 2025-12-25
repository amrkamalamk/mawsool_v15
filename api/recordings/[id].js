
/**
 * Vercel Serverless Function
 * Securely proxies call recordings from Genesys Cloud UAE to the frontend.
 */
export default async function handler(req, res) {
  const { id, token: queryToken } = req.query; // Conversation ID and optional token
  const token = process.env.GENESYS_ACCESS_TOKEN || queryToken;
  const region = 'mec1.pure.cloud'; // UAE Region

  // 1. Validate environment
  if (!token || token === 'undefined' || token.trim() === '') {
    return res.status(500).json({ 
      error: 'Backend Configuration Error', 
      message: 'No Genesys access token provided. Please log in again.' 
    });
  }

  if (!id) {
    return res.status(400).json({ error: 'Bad Request', message: 'Conversation ID is required.' });
  }

  try {
    // 2. Fetch recording metadata
    // Using a list request first to find the specific recording ID and its state
    const listUrl = `https://api.${region}/api/v2/conversations/${id}/recordings?maxWaitMs=5000`;
    const listRes = await fetch(listUrl, {
      headers: { 
        'Authorization': `Bearer ${token}`, 
        'Accept': 'application/json' 
      }
    });

    if (!listRes.ok) {
      const status = listRes.status;
      const errText = await listRes.text();
      let msg = "Failed to list recordings.";
      try { 
        const errJson = JSON.parse(errText);
        msg = errJson.message || msg;
      } catch(e) {}
      
      return res.status(status).json({ error: 'Genesys API Error', message: msg });
    }

    const recordings = await listRes.json();
    const recs = Array.isArray(recordings) ? recordings : [recordings];
    
    if (recs.length === 0) {
      return res.status(404).json({ 
        error: 'Not Found', 
        message: 'Recording is not yet available in the system. Genesys typically takes 60-120 seconds after a call ends to process the audio.' 
      });
    }

    // 3. Find the best playable recording
    // Sort by fileState (AVAILABLE is better than UPLOADED) and media type
    const recording = recs.find(r => r.fileState === 'AVAILABLE' && r.media === 'AUDIO') || 
                      recs.find(r => r.fileState !== 'DELETED' && r.media === 'AUDIO') || 
                      recs[0];
    
    if (!recording || recording.fileState === 'DELETED') {
      return res.status(410).json({ error: 'Gone', message: 'The recording has been deleted from Genesys Cloud storage.' });
    }

    // 4. Fallback check: Does the list item already have a URI?
    let finalMediaUri = recording.mediaUri || 
                        (recording.mediaUris && recording.mediaUris.web ? recording.mediaUris.web.uri : null);

    if (!finalMediaUri) {
      // 5. Explicitly request the media URI for the specific recording
      // format=MP3 triggers transcoding
      // download=true often forces the API to provide the URI or redirect to it
      const mediaUrl = `https://api.${region}/api/v2/conversations/${id}/recordings/${recording.id}?format=MP3&download=true`;
      const mediaRes = await fetch(mediaUrl, {
        headers: { 
          'Authorization': `Bearer ${token}`, 
          'Accept': 'application/json' 
        },
        redirect: 'follow' // Follow redirects to S3 if they occur
      });

      // Handle 202 Accepted (Processing/Transcoding)
      if (mediaRes.status === 202) {
        return res.status(202).json({ 
          error: 'Processing', 
          message: 'Audio transcoding in progress. Status: ' + recording.fileState + '. Please retry in 10 seconds.' 
        });
      }

      if (!mediaRes.ok) {
        return res.status(mediaRes.status).json({ 
          error: 'Media Request Failed', 
          message: `Genesys returned ${mediaRes.status} during media generation request.` 
        });
      }

      // If the response is already an audio stream (due to redirect follow), pipe it immediately
      const contentType = mediaRes.headers.get('content-type') || '';
      if (contentType.includes('audio') || contentType.includes('mpeg') || contentType.includes('octet-stream')) {
        const audioBuffer = await mediaRes.arrayBuffer();
        res.setHeader('Content-Type', contentType || 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).send(Buffer.from(audioBuffer));
      }

      // Otherwise, parse the JSON response to find the URI
      const mediaData = await mediaRes.json();
      finalMediaUri = mediaData.mediaUri || 
                      (mediaData.mediaUris && mediaData.mediaUris.web ? mediaData.mediaUris.web.uri : null) ||
                      (mediaData.mediaUris && mediaData.mediaUris.mp3 ? mediaData.mediaUris.mp3.uri : null) ||
                      (mediaData.mediaUris && Object.values(mediaData.mediaUris)[0]?.uri);
    }

    if (!finalMediaUri || finalMediaUri.trim() === '') {
      return res.status(404).json({ 
        error: 'No URI', 
        message: 'Recording metadata found (State: ' + (recording.fileState || 'Unknown') + '), but download link is missing. This usually resolves after 2-3 retries while Genesys generates the file.' 
      });
    }

    // 6. Stream the audio bytes from the generated URI
    const audioRes = await fetch(finalMediaUri);
    if (!audioRes.ok) {
      return res.status(audioRes.status).json({ error: 'Stream Error', message: 'The underlying cloud storage rejected the stream request.' });
    }

    const audioContentType = audioRes.headers.get('content-type') || 'audio/mpeg';
    const contentLength = audioRes.headers.get('content-length');

    res.setHeader('Content-Type', audioContentType);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const arrayBuffer = await audioRes.arrayBuffer();
    return res.status(200).send(Buffer.from(arrayBuffer));

  } catch (err) {
    console.error('Recording Proxy Crash:', err);
    return res.status(500).json({ 
      error: 'Internal Server Error', 
      message: err.message || 'An unexpected error occurred in the recording proxy.' 
    });
  }
}
