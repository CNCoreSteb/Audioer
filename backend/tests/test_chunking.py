import pytest

from audioer_backend.chunking import TimedToken, align_sentences, group_regions, join_sentences, split_sentences


def test_group_regions_merges_close_regions_up_to_max_len():
    regions = [(0.0, 5.0), (5.5, 10.0), (11.0, 20.0), (25.0, 27.0)]
    assert group_regions(regions, max_len=28, max_gap=2) == [(0.0, 20.0), (25.0, 27.0)]


def test_group_regions_splits_overlong_regions_evenly():
    out = group_regions([(0.0, 70.0)], max_len=28)
    assert len(out) == 3
    assert out[0] == (0.0, 70 / 3)
    assert out[-1][1] == 70.0


def test_group_regions_respects_max_len_when_merging():
    out = group_regions([(0.0, 20.0), (20.5, 30.0)], max_len=28)
    assert out == [(0.0, 20.0), (20.5, 30.0)]


def test_split_sentences_cjk_and_latin():
    assert split_sentences("你好。今天天气不错！我们走吧") == ["你好。", "今天天气不错！", "我们走吧"]
    assert split_sentences("Hello there. It costs 3.14 dollars! OK") == ["Hello there.", "It costs 3.14 dollars!", "OK"]
    assert split_sentences("こんにちは。元気ですか？") == ["こんにちは。", "元気ですか？"]


def test_split_sentences_keeps_common_english_abbreviations():
    assert split_sentences("Mr. Smith met Dr. Lee. They talked.") == ["Mr. Smith met Dr. Lee.", "They talked."]
    assert split_sentences("Use e.g. this method. It works.") == ["Use e.g. this method.", "It works."]
    assert split_sentences("The U.S. market grew. Shares rose.") == ["The U.S. market grew.", "Shares rose."]
    assert split_sentences("J. R. R. Tolkien wrote it. Readers enjoyed it.") == [
        "J. R. R. Tolkien wrote it.",
        "Readers enjoyed it.",
    ]


def test_split_sentences_breaks_after_sentence_final_etc():
    # etc. 后面接小写时是句中缩写；接大写开头的新句时按真正的句末处理
    assert split_sentences("They packed pens, notebooks, etc. Everyone left.") == [
        "They packed pens, notebooks, etc.",
        "Everyone left.",
    ]
    assert split_sentences("Use pens, notebooks, etc. every day.") == ["Use pens, notebooks, etc. every day."]


def test_split_sentences_abbreviations_do_not_affect_cjk_or_numbers():
    assert split_sentences("圆周率是 3.14。接下來ですか？はい") == ["圆周率是 3.14。", "接下來ですか？", "はい"]


def test_split_sentences_keeps_closing_quotes_with_sentence():
    assert split_sentences("他说：“好。”然后走了。") == ["他说：“好。”", "然后走了。"]


def test_split_sentences_breaks_long_text_at_commas():
    text = "这是一段非常非常长的没有句号的文字，" * 4
    parts = split_sentences(text, max_chars=20)
    assert len(parts) > 1
    assert "".join(parts) == text.strip()


def test_align_sentences_words_reconstruct_text_exactly():
    tokens = [
        TimedToken("Hello", 0.0, 0.4),
        TimedToken("there", 0.5, 0.9),
        TimedToken("It", 1.2, 1.3),
        TimedToken("works", 1.4, 1.8),
    ]
    out = align_sentences(["Hello there.", "It works!"], tokens, fallback_start=0, fallback_end=2)
    assert [s.text for s in out] == ["Hello there.", "It works!"]
    assert (out[0].start, out[0].end) == (0.0, 0.9)
    assert (out[1].start, out[1].end) == (1.2, 1.8)
    for s in out:
        assert "".join(w.text for w in s.words) == s.text


def test_align_sentences_cjk_character_tokens():
    tokens = [TimedToken(c, i * 0.2, i * 0.2 + 0.2) for i, c in enumerate("大家好欢迎收听")]
    out = align_sentences(["大家好，", "欢迎收听。"], tokens, fallback_start=0, fallback_end=2)
    assert out[0].end == pytest.approx(0.6)
    assert out[1].start == pytest.approx(0.6)
    assert "".join(w.text for w in out[1].words) == "欢迎收听。"


def test_align_sentences_without_tokens_interpolates():
    out = align_sentences(["一二三。", "四五六七八九。"], [], fallback_start=10, fallback_end=20)
    assert out[0].start == 10
    assert out[1].end == 20
    assert out[0].end < out[1].start + 1e-9
    assert out[0].words == []


def test_split_sentences_never_breaks_inside_latin_words_or_numbers():
    text = " ".join(["internationalization"] * 12)
    parts = split_sentences(text, max_chars=12)
    assert len(parts) > 1 and " ".join(parts) == text
    text = "The total was 1,000,000 dollars and the meeting at 12:30 was moved"
    for limit in range(2, 12):
        assert " ".join(split_sentences(text, max_chars=limit)) == text


def test_join_sentences_adds_space_only_between_latin():
    assert join_sentences(["Hello everyone.", "Welcome to the show."]) == "Hello everyone. Welcome to the show."
    assert join_sentences(["今天很好。", "出去走走。"]) == "今天很好。出去走走。"
    assert join_sentences(["我用 Python。", "It works.", "好的。"]) == "我用 Python。It works.好的。"
    assert join_sentences(["“你好。”", "“再见。”"]) == "“你好。”“再见。”"
    assert join_sentences(["“Hello.”", "“Bye.”"]) == "“Hello.” “Bye.”"
    assert join_sentences([]) == ""
