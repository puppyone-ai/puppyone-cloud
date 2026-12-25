from src.platform.project import computers


def test_a_reader_names_the_computers_and_never_fails_the_list(monkeypatch):
    monkeypatch.setattr(computers, "_reader", None)
    assert computers.computer_platforms(["p"]) == {}
    computers.register_computer_platforms(lambda ids: {ids[0]: "windows"})
    assert computers.computer_platforms(["p", "q"]) == {"p": "windows"}

    def broken(ids):
        raise RuntimeError("database")

    computers.register_computer_platforms(broken)
    assert computers.computer_platforms(["p"]) == {}
