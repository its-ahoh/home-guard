import pytest

from custom_components.home_guard.people import MEMBER, OWNER, SHARED, People, Refused, check_pin, hash_pin


class Clock:
    now = 1000.0


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
async def people(hass, clock):
    return People(hass, lambda: None, lambda: clock.now)


async def user(hass, name, admin=False):
    return await hass.auth.async_create_user(name, group_ids=["system-admin" if admin else "system-users"])


async def roles(people):
    return {u.name: r for u, r in await people.list()}


async def test_administrators_start_as_owners(hass, people):
    await user(hass, "Alex", admin=True)
    await user(hass, "Sam")
    assert await roles(people) == {"Alex": OWNER, "Sam": MEMBER}


async def test_an_unknown_account_gets_the_least(hass, people):
    await user(hass, "Alex", admin=True)
    robot = await hass.auth.async_create_system_user("Robot")
    assert (await people.find(robot.id))[1] == SHARED
    assert (await people.find("nobody"))[1] == SHARED


async def test_there_is_always_an_owner(hass, people):
    alex, sam = await user(hass, "Alex", admin=True), await user(hass, "Sam")
    with pytest.raises(Refused, match="only owner"):
        await people.set_role(alex.id, MEMBER)
    with pytest.raises(Refused, match="next owner"):
        await people.set_role(alex.id, MEMBER, alex.id)
    await people.set_role(alex.id, SHARED, sam.id)
    assert await roles(people) == {"Alex": SHARED, "Sam": OWNER}

    await hass.auth.async_remove_user(sam)
    assert await roles(people) == {"Alex": OWNER}


def test_a_pin_is_stored_as_a_hash():
    stored = hash_pin("1234")
    assert "1234" not in stored
    assert stored != hash_pin("1234")
    assert check_pin("1234", stored) and not check_pin("1235", stored)
    for bad in ("123", "123456789", "12a4", "", "１２３４"):
        with pytest.raises(Refused):
            hash_pin(bad)


async def test_pins(people, clock):
    await people.save_pin(None, {"name": " Guest ", "pin": "1234", "until": 2000.0})
    await people.save_pin(None, {"name": "Home", "pin": "5678"})
    assert await people.name_for_pin("1234") == "Guest"
    with pytest.raises(Refused, match="name is taken"):
        await people.save_pin(None, {"name": "Home", "pin": "1111"})
    with pytest.raises(Refused, match="PIN is taken"):
        await people.save_pin("Home", {"pin": "1234"})
    with pytest.raises(Refused, match="4 to 8"):
        await people.save_pin(None, {"name": "New"})

    clock.now = 2001
    with pytest.raises(Refused, match="Wrong PIN"):
        await people.name_for_pin("1234")
    await people.save_pin("Guest", {"name": "Visitor", "until": None})
    assert await people.name_for_pin("1234") == "Visitor"
    await people.remove_pin("Visitor")
    with pytest.raises(Refused, match="Wrong PIN"):
        await people.name_for_pin("1234")


async def test_wrong_pins_lock_all_pins_for_a_minute(people, clock):
    await people.save_pin(None, {"name": "Home", "pin": "5678"})
    for _ in range(5):
        with pytest.raises(Refused) as err:
            await people.name_for_pin("0000")
        assert err.value.code == "wrong_pin"
    with pytest.raises(Refused) as err:
        await people.name_for_pin("5678")
    assert err.value.code == "locked"
    clock.now += 61
    assert await people.name_for_pin("5678") == "Home"
