const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');

/**
 * Persists Baileys auth creds and Signal keys in Supabase `public.wa_sessions`
 * so WhatsApp sessions survive container restarts on Hugging Face Spaces / Koyeb.
 */
async function useSupabaseAuthState(supabase, userId, sessionToken) {
  const { data: existing, error } = await supabase
    .from('wa_sessions')
    .select('creds, keys')
    .eq('user_id', userId)
    .eq('session_token', sessionToken)
    .maybeSingle();

  if (error) {
    throw new Error('Failed to load wa_sessions: ' + error.message);
  }

  let creds;
  if (existing?.creds && Object.keys(existing.creds).length > 0) {
    creds = JSON.parse(JSON.stringify(existing.creds), BufferJSON.reviver);
  } else {
    creds = initAuthCreds();
  }

  let keyStore = {};
  if (existing?.keys && Object.keys(existing.keys).length > 0) {
    keyStore = JSON.parse(JSON.stringify(existing.keys), BufferJSON.reviver);
  }

  const persist = async () => {
    const serializedCreds = JSON.parse(JSON.stringify(creds, BufferJSON.replacer));
    const serializedKeys = JSON.parse(JSON.stringify(keyStore, BufferJSON.replacer));
    await supabase.from('wa_sessions').upsert(
      {
        user_id: userId,
        session_token: sessionToken,
        creds: serializedCreds,
        keys: serializedKeys,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,session_token' }
    );
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          const typeMap = keyStore[type] || {};
          for (const id of ids) {
            let value = typeMap[id];
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            if (value !== undefined) {
              data[id] = value;
            }
          }
          return data;
        },
        set: async (data) => {
          for (const category of Object.keys(data)) {
            if (!keyStore[category]) keyStore[category] = {};
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              if (value) {
                keyStore[category][id] = value;
              } else {
                delete keyStore[category][id];
              }
            }
          }
          await persist();
        },
      },
    },
    saveCreds: persist,
  };
}

module.exports = { useSupabaseAuthState };
