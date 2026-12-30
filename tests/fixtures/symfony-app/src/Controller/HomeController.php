<?php

namespace App\Controller;

use Symfony\Component\HttpFoundation\Response;

final class HomeController
{
	public function __invoke(): Response
	{
		return new Response('<!DOCTYPE html><title>Symfony fixture</title><h1>Symfony fixture</h1>');
	}
}
