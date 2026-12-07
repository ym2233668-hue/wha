const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');

function useSupabaseAuthState(supabase, sessionKey) {
  const tableName = 'wa_sessions';

  async function readData(category, id) {
    const key = `${sessionKey}:${category}:${id}`;
    const { data, error } = await supabase
      .from(tableName)
      .select('data')
      .eq('session_key', key)
      .maybeSingle();

    if (error || !data || !data.data) return null;
    return JSON.parse(JSON.stringify(data.data), BufferJSON.reviver);
  }

  async function writeData(category, id, value) {
    const key = `${sessionKey}:${category}:${id}`;
    const serialized = JSON.parse(JSON.stringify(value, BufferJSON.replacer));

    await supabase
      .from(tableName)
      .upsert(
        {
          session_key: key,
          data: serialized,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'session_key' }
      );
  }

  async function removeData(category, id) {
    const key = `${sessionKey}:${category}:${id}`;
    await supabase
      .from(tableName)
      .delete()
      .eq('session_key', key);
  }

  return (async () => {
    const creds = (await readData('creds', 'main')) || initAuthCreds();

    return {
      state: {
        creds,
        keys: {
          get: async (type, ids) => {
            const result = {};
            await Promise.all(
              ids.map(async (id) => {
                let value = await readData(type, id);
                if (type === 'app-state-sync-key' && value) {
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                result[id] = value;
              })
            );
            return result;
          },
          set: async (data) => {
            const tasks = [];
            for (const category of Object.keys(data)) {
              for (const id of Object.keys(data[category])) {
                const value = data[category][id];
                if (value) {
                  tasks.push(writeData(category, id, value));
                } else {
                  tasks.push(removeData(category, id));
                }
              }
            }
            await Promise.all(tasks);
          },
        },
      },
      saveCreds: async () => {
        await writeData('creds', 'main', creds);
      },
    };
  })();
}

module.exports = { useSupabaseAuthState };
