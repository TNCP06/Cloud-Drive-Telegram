import asyncio
import os
import sys
import types
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, os.path.dirname(__file__))

if "psycopg_pool" not in sys.modules:
    pool = types.ModuleType("psycopg_pool")
    pool.AsyncConnectionPool = object
    sys.modules["psycopg_pool"] = pool

import bot as bot_mod  # noqa: E402


class _FakeDb:
    def __init__(self, initial=None):
        self.settings = dict(initial or {})
        self.executed = []

    async def execute(self, sql, params=None):
        self.executed.append((sql, params))
        low = sql.lower()
        if "select value from bot_settings" in low:
            key = params[0]
            if key in self.settings:
                return SimpleNamespace(rows=[(self.settings[key],)])
            return SimpleNamespace(rows=[])
        if "insert into bot_settings" in low:
            self.settings[params[0]] = params[1]
            return SimpleNamespace(rows=[])
        return SimpleNamespace(rows=[])


def _make_message(msg_id: int, chat_id: int = 100, caption: str = "", file_name: str = "ep01.mp4", media_group_id=None):
    async def _reply_text(text, **kwargs):
        return SimpleNamespace(message_id=9000 + msg_id, chat_id=chat_id, text=text)

    return SimpleNamespace(
        message_id=msg_id,
        chat_id=chat_id,
        caption=caption,
        text=None,
        media_group_id=media_group_id,
        photo=None,
        video=SimpleNamespace(file_name=file_name, file_size=2048, file_id=f"fid_{msg_id}", thumbnail=None),
        animation=None,
        document=None,
        forward_origin=None,
        forward_date=None,
        forward_from_chat=None,
        forward_from_message_id=None,
        date=None,
        reply_text=AsyncMock(side_effect=_reply_text),
    )


class AutoMetaBotTest(unittest.IsolatedAsyncioTestCase):
    async def test_auto_meta_setting_roundtrip_and_cache(self):
        db = _FakeDb()
        bot_data = {}
        self.assertFalse(await bot_mod.is_auto_meta_enabled(db, 42, bot_data))
        await bot_mod.set_auto_meta_enabled(db, 42, True, bot_data)
        self.assertEqual(db.settings["auto_meta:42"], "1")
        self.assertTrue(await bot_mod.is_auto_meta_enabled(db, 42, bot_data))
        # Fresh bot_data should still read persisted DB state.
        self.assertTrue(await bot_mod.is_auto_meta_enabled(db, 42, {}))
        await bot_mod.set_auto_meta_enabled(db, 42, False, bot_data)
        self.assertEqual(db.settings["auto_meta:42"], "0")
        self.assertFalse(await bot_mod.is_auto_meta_enabled(db, 42, {}))

    async def test_single_files_reply_per_chat_in_auto_mode(self):
        db = _FakeDb({"auto_meta:1": "1"})
        sent_msgs = []
        edited_msgs = []

        async def _send_message(**kwargs):
            mid = 500 + len(sent_msgs)
            sent_msgs.append((mid, kwargs))
            return SimpleNamespace(message_id=mid, chat_id=kwargs["chat_id"])

        async def _edit_message_text(**kwargs):
            edited_msgs.append(kwargs)
            return SimpleNamespace(message_id=kwargs["message_id"])

        copied = []

        async def _copy_message(**kwargs):
            copied.append(kwargs)
            return SimpleNamespace(message_id=8000 + len(copied))

        bot_api = SimpleNamespace(
            send_message=AsyncMock(side_effect=_send_message),
            edit_message_text=AsyncMock(side_effect=_edit_message_text),
            copy_message=AsyncMock(side_effect=_copy_message),
            delete_message=AsyncMock(),
        )
        ctx = SimpleNamespace(bot=bot_api, bot_data={"db": db}, user_data={})

        with (
            patch.object(bot_mod, "is_user_authorized", new=AsyncMock(return_value=True)),
            patch.object(bot_mod, "index_bot_copy", new=AsyncMock()) as idx_mock,
        ):
            for idx in (1, 2):
                msg = _make_message(10 + idx, file_name=f"Anime Ep 0{idx}.mp4", caption=f"Anime Ep 0{idx} #anime")
                upd = SimpleNamespace(effective_user=SimpleNamespace(id=1), message=msg)
                await bot_mod.on_private_file(upd, ctx)

        self.assertEqual(len(copied), 2)
        self.assertEqual(idx_mock.await_count, 2)
        # Each individual file gets its own reply pointing to its own message_id
        self.assertEqual([k["reply_to_message_id"] for _, k in sent_msgs], [11, 12])
        self.assertEqual(len(edited_msgs), 2)
        self.assertIn("Auto-Saved!", edited_msgs[0]["text"])
        self.assertIn("Anime Ep 01", edited_msgs[0]["text"])
        self.assertIn("anime", edited_msgs[0]["text"])

    async def test_album_debounces_and_sends_single_summary_reply(self):
        db = _FakeDb({"auto_meta:1": "1"})
        sent_msgs = []
        edited_msgs = []
        copied = []

        async def _send_message(**kwargs):
            mid = 600 + len(sent_msgs)
            sent_msgs.append((mid, kwargs))
            return SimpleNamespace(message_id=mid, chat_id=kwargs["chat_id"])

        async def _edit_message_text(**kwargs):
            edited_msgs.append(kwargs)
            return SimpleNamespace(message_id=kwargs["message_id"])

        async def _copy_message(**kwargs):
            copied.append(kwargs)
            return SimpleNamespace(message_id=9000 + len(copied))

        bot_api = SimpleNamespace(
            send_message=AsyncMock(side_effect=_send_message),
            edit_message_text=AsyncMock(side_effect=_edit_message_text),
            copy_message=AsyncMock(side_effect=_copy_message),
            delete_message=AsyncMock(),
        )
        ctx = SimpleNamespace(bot=bot_api, bot_data={"db": db}, user_data={})

        with (
            patch.object(bot_mod, "AUTO_META_ALBUM_DELAY_S", 0.05),
            patch.object(bot_mod, "is_user_authorized", new=AsyncMock(return_value=True)),
            patch.object(bot_mod, "index_bot_copy", new=AsyncMock()) as idx_mock,
            patch.object(asyncio, "sleep", wraps=asyncio.sleep),
        ):
            # Member 1 arrives WITHOUT caption; member 2 arrives WITH caption & tags.
            m1 = _make_message(21, caption="", file_name="clip_a.mp4", media_group_id="grp-1")
            m2 = _make_message(22, caption="Trip Highlight #holiday #video", file_name="clip_b.mp4", media_group_id="grp-1")
            await bot_mod.on_private_file(SimpleNamespace(effective_user=SimpleNamespace(id=1), message=m1), ctx)
            await bot_mod.on_private_file(SimpleNamespace(effective_user=SimpleNamespace(id=1), message=m2), ctx)
            # Wait for debounce task to flush
            await asyncio.sleep(0.75)

        self.assertEqual(len(copied), 2)
        self.assertEqual(idx_mock.await_count, 2)
        # Album gets ONLY ONE summary reply for the whole group, with the merged caption title & tags!
        self.assertEqual(len(sent_msgs), 1)
        self.assertEqual(sent_msgs[0][1]["reply_to_message_id"], 21)
        self.assertEqual(len(edited_msgs), 1)
        self.assertIn("Auto-Saved Album (2 files)!", edited_msgs[0]["text"])
        self.assertIn("Trip Highlight", edited_msgs[0]["text"])
        self.assertIn("holiday, video", edited_msgs[0]["text"])

    async def test_on_auto_command_and_enable_auto_flushes_queue(self):
        db = _FakeDb()
        sent_msgs = []
        edited_msgs = []
        copied = []

        async def _send_message(**kwargs):
            mid = 700 + len(sent_msgs)
            sent_msgs.append((mid, kwargs))
            return SimpleNamespace(message_id=mid, chat_id=kwargs["chat_id"])

        async def _edit_message_text(**kwargs):
            edited_msgs.append(kwargs)
            return SimpleNamespace(message_id=kwargs["message_id"])

        async def _copy_message(**kwargs):
            copied.append(kwargs)
            return SimpleNamespace(message_id=9500 + len(copied))

        bot_api = SimpleNamespace(
            send_message=AsyncMock(side_effect=_send_message),
            edit_message_text=AsyncMock(side_effect=_edit_message_text),
            copy_message=AsyncMock(side_effect=_copy_message),
            delete_message=AsyncMock(),
        )
        ctx = SimpleNamespace(bot=bot_api, bot_data={"db": db}, user_data={}, args=[])

        cmd_msg = _make_message(50)
        with patch.object(bot_mod, "is_user_authorized", new=AsyncMock(return_value=True)):
            await bot_mod.on_auto(SimpleNamespace(effective_user=SimpleNamespace(id=7), message=cmd_msg), ctx)
            self.assertTrue(await bot_mod.is_auto_meta_enabled(db, 7, ctx.bot_data))

            ctx.args = ["off"]
            await bot_mod.on_auto(SimpleNamespace(effective_user=SimpleNamespace(id=7), message=cmd_msg), ctx)
            self.assertFalse(await bot_mod.is_auto_meta_enabled(db, 7, ctx.bot_data))

            # Queue 2 manual items then click upload:enable_auto
            ctx.user_data["upload_file"] = {
                "message_ids": [101],
                "messages": [_make_message(101, file_name="One.mp4")],
                "chat_id": 100,
                "kind": "media",
                "auto_title": "One",
                "auto_tags": ["tag1"],
                "flow_msg_ids": [301],
            }
            ctx.user_data["upload_queue"] = [
                {
                    "message_ids": [102],
                    "messages": [_make_message(102, file_name="Two.mp4")],
                    "chat_id": 100,
                    "kind": "media",
                    "auto_title": "Two",
                    "auto_tags": ["tag2"],
                    "flow_msg_ids": [302],
                }
            ]
            cb_msg = SimpleNamespace(message_id=301, chat_id=100, reply_text=AsyncMock())
            query = SimpleNamespace(
                data="upload:enable_auto",
                message=cb_msg,
                answer=AsyncMock(),
                edit_message_text=AsyncMock(),
            )
            with patch.object(bot_mod, "index_bot_copy", new=AsyncMock()):
                await bot_mod.on_callback_query(
                    SimpleNamespace(effective_user=SimpleNamespace(id=7), callback_query=query),
                    ctx,
                )

        self.assertTrue(await bot_mod.is_auto_meta_enabled(db, 7, ctx.bot_data))
        self.assertEqual(len(copied), 2)
        self.assertNotIn("upload_file", ctx.user_data)
        self.assertNotIn("upload_queue", ctx.user_data)


if __name__ == "__main__":
    unittest.main()
