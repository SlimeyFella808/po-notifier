require('dotenv').config();
const { App } = require('@slack/bolt');
const { createClient } = require('@supabase/supabase-js');
const { v4: uuidv4 } = require('uuid');
const cron = require('node-cron');

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  socketMode: false,
  appToken: process.env.SLACK_APP_TOKEN,
  port: process.env.PORT || 3000
});

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const DEDICATED_CHANNEL = process.env.DEDICATED_CHANNEL;

/* ---------------------- SLASH COMMAND: /receive-po ---------------------- */

app.command('/receive-po', async ({ ack, body, client }) => {
  await ack();

  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'po_form',
      title: { type: 'plain_text', text: 'Received PO' },
      submit: { type: 'plain_text', text: 'Submit' },
      blocks: [
        {
          type: 'input',
          block_id: 'recipient_user',
          element: {
            type: 'users_select',
            action_id: 'selected_user'
          },
          label: { type: 'plain_text', text: 'Recipient User' }
        },
        {
          type: 'input',
          block_id: 'manager_user',
          element: {
            type: 'users_select',
            action_id: 'selected_manager'
          },
          label: { type: 'plain_text', text: 'Manager' }
        },
        {
          type: 'input',
          block_id: 'po_number',
          element: {
            type: 'plain_text_input',
            action_id: 'po_input'
          },
          label: { type: 'plain_text', text: 'PO Number' }
        },
        {
          type: 'input',
          block_id: 'items',
          element: {
            type: 'plain_text_input',
            action_id: 'items_input'
          },
          label: { type: 'plain_text', text: 'Items' }
        },
        {
          type: 'input',
          block_id: 'shelf',
          element: {
            type: 'plain_text_input',
            action_id: 'shelf_input'
          },
          label: { type: 'plain_text', text: 'Shelf Location' }
        }
      ]
    }
  });
});

/* ---------------------- FORM SUBMISSION ---------------------- */

app.view('po_form', async ({ ack, body, view, client }) => {
  await ack();

  const id = uuidv4();
  const recipient = view.state.values.recipient_user.selected_user.selected_user;
  const manager = view.state.values.manager_user.selected_manager.selected_manager;
  const po = view.state.values.po_number.po_input.value;
  const items = view.state.values.items.items_input.value;
  const shelf = view.state.values.shelf.shelf_input.value;

  const { data: inserted } = await supabase.from('purchase_orders').insert([{
    id,
    po_number: po,
    items,
    shelf_location: shelf,
    recipient_user: recipient,
    manager_user: manager,
    created_by: body.user.id,
    status: 'pending'
  }]).select().single();

  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `📦 *PO #${po}*\n*Recipient:* <@${recipient}>\n*Manager:* <@${manager}>\n*Items:* ${items}\n*Location:* ${shelf}\n\n*Status:* Pending`
      }
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Acknowledge" },
          action_id: "acknowledge_po",
          value: id,
          style: "primary"
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Picked Up" },
          action_id: "pickup_po",
          value: id
        }
      ]
    }
  ];

  const dm = await client.chat.postMessage({
    channel: recipient,
    text: "Your order has arrived.",
    blocks
  });

  const channelMsg = await client.chat.postMessage({
    channel: DEDICATED_CHANNEL,
    text: "New PO Received",
    blocks
  });

  await supabase.from('purchase_orders').update({
    dm_ts: dm.ts,
    channel_ts: channelMsg.ts
  }).eq('id', id);
});

/* ---------------------- ACTION HANDLERS ---------------------- */

app.action('acknowledge_po', async ({ ack, body, client }) => {
  await ack();
  await updateStatus(body.actions[0].value, 'acknowledged', client);
});

app.action('pickup_po', async ({ ack, body, client }) => {
  await ack();
  await updateStatus(body.actions[0].value, 'picked_up', client);
});

async function updateStatus(id, status, client) {
  const { data } = await supabase
    .from('purchase_orders')
    .update({ status })
    .eq('id', id)
    .select()
    .single();

  const statusText = status === 'picked_up' ? "📦 Picked Up" : "✅ Acknowledged";

  const updatedBlocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `📦 *PO #${data.po_number}*\n*Status:* ${statusText}`
      }
    }
  ];

  await client.chat.update({
    channel: DEDICATED_CHANNEL,
    ts: data.channel_ts,
    blocks: updatedBlocks,
    text: statusText
  });

  await client.chat.update({
    channel: data.recipient_user,
    ts: data.dm_ts,
    blocks: updatedBlocks,
    text: statusText
  });
}

/* ---------------------- SEARCH COMMAND ---------------------- */

app.command('/po', async ({ ack, command, client }) => {
  await ack();
  const poNumber = command.text.trim();

  const { data } = await supabase
    .from('purchase_orders')
    .select('*')
    .eq('po_number', poNumber)
    .single();

  if (!data) {
    await client.chat.postEphemeral({
      channel: command.channel_id,
      user: command.user_id,
      text: "PO not found."
    });
    return;
  }

  await client.chat.postEphemeral({
    channel: command.channel_id,
    user: command.user_id,
    text: `PO #${data.po_number}\nStatus: ${data.status}`
  });
});

/* ---------------------- 72 HOUR CHECK ---------------------- */

cron.schedule('0 * * * *', async () => {
  const { data } = await supabase
    .from('purchase_orders')
    .select('*')
    .eq('status', 'pending');

  const now = new Date();

  for (const po of data || []) {
    const created = new Date(po.created_at);
    const diff = (now - created) / (1000 * 60 * 60);

    if (diff >= 72) {
      await supabase.from('purchase_orders')
        .update({ status: 'overdue' })
        .eq('id', po.id);

      await app.client.chat.postMessage({
        channel: po.recipient_user,
        text: `🚨 PO #${po.po_number} is OVERDUE for pickup.`
      });
    }
  }
});

/* ---------------------- START SERVER ---------------------- */

(async () => {
  await app.start(process.env.PORT || 3000);
  console.log('⚡️ PO Notifier running');
})();
